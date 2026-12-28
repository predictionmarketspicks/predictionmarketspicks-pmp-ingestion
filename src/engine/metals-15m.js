// 15-minute commodity edge engine — KXGOLD15M + KXSILVER15M + KXWTI15M.
//
// Writes ONE widget_payloads row per tool (gold-edge-15m / silver-edge-15m) on
// a short timer while a window is open. The site reads those rows and its client
// island re-polls our own JSON route every 10s, so this engine only has to be
// fresh, not real-time. (The browser used to poll Pyth Hermes directly; that was
// CSP-blocked from launch and Hermes went behind a paid key on 2026-08-26.)
//
// WHAT THIS IS NOT: a directional pick engine. There is no options chain at a
// 15-minute horizon, and V2.1 showed the momentum-driven directional model
// collapsing to the base rate at the HOURLY horizon (Brier 0.2243 vs the
// market's 0.2167 — the book beat the model on its own product). At 15 minutes
// that gets worse. So fair value here is computed with mu = 0 DELIBERATELY:
// once the window opens the strike K is locked and fair value is arithmetic,
// not forecasting. Do not add a drift term without a promotion gate. Measured
// 2026-09-23: following the page's ▲/▼ at its first reading lost −1.39¢ (gold) /
// −2.12¢ (silver) per contract after fees over 2,925 windows each, at the mid
// (site repo handoffs/METALS_15M_ARROWS_DEMOTE_2026-09-23.md).
//
// SETTLEMENT vs OUR SPOT. Kalshi settles on Pyth's 1-minute candle close vs the
// candle close at window open, on GATED index symbols (Metal.Index.GOLD/USD,
// Metal.Index.SILVER/USD) that no free feed can read. So the engine prices on a
// PROXY and measures it, never assumes it:
//
//   KXGOLD15M / KXSILVER15M — since 2026-09-23 the spot is Swissquote's PUBLIC
//     interbank quote (src/feeds/swissquote.js, routed via feeds/pyth.js getPrice;
//     Pythnet's XAU/XAG accounts went dead 2026-09-22). Measured before the switch
//     (FX spot vs Kalshi's own `expiration_value`, 4 days): gold 100.0% verdict
//     agreement over 244 windows, silver 98.8% over 256. Every settle since is
//     scored by the site repo's scripts/check-metals-spot-proxy.mjs (every 3h,
//     #bot-logs below 95%) from metals_spot_marks.
//     (Until 2026-09-22 it was Pyth's public Metal.XAU/USD / Metal.XAG/USD —
//     99.5% / 99.0% over 200 windows each; that feed is gone.)
//   KXWTI15M — since 2026-09-28 a live front-month WTI proxy re-anchored every
//     window to Kalshi's own settle prints (src/feeds/wti-proxy.js — the evidence,
//     the vendor and the roll logic live there): 97.2% verdict agreement over 176
//     windows vs 96.5% for the front-month future itself. (Until 2026-09-15 it was
//     Pythnet's front-month future, 99.5% over 200; both public Pythnet RPCs are
//     now closed.)
//
// "Verdict agreement" = would this feed have called the same up/down result.
// That is the metric that decides a contract; price error is scale-dependent.
// Crypto 15m series settle on CF Benchmarks and are NOT covered by this engine.
//
// ⛔ THE SPOT NEVER LEAVES THE ENGINE (Benny 2026-09-23: "use kalshi instead").
// widget_payloads is anon-readable, so the row written is publicEnvelope(): the raw
// quote is stripped and only `above_reference` (which side of Kalshi's locked
// reference it sits on) goes out. The spot stays an internal input — fair value,
// the settle/signal captures, metals_spot_marks. The price a reader sees anywhere
// (page, API, Discord, /health) is Kalshi's own locked reference (`strike`).
//
// Why widget_payloads and not commodity_edge_signals: that table is
// strike-ladder-shaped AND carries the tool_picks mint trigger. Writing 96
// windows/day into it would either mint junk picks or force trigger surgery.
// One payload row per tool, upserted in place, is the Oracle-dashboard pattern
// and keeps the graded record clean by construction.
//
// Spec: prediction-marketspicks/handoffs/GOLD_SILVER_15M_EDGE_2026-08-05.md

import { getPrice } from '../feeds/pyth.js';
import { WTI_PROXY_SYMBOL } from '../feeds/wti-proxy.js';
import { getShortHorizonStats, bufferStats } from './short-horizon-vol.js';
import { normCdf } from './options.js';
import {
  upsertWidgetPayloads,
  recordFifteenMinObservation,
  recordSettlementSpotCapture,
  finalizeFifteenMinSettle,
  fetchUngradedFifteenMinWindows,
} from '../delivery/supabase.js';
import { registerFeed, markFeedRequired, setFeedStatus, recordTick } from '../observability/health.js';
import { getMetalsLiveTop } from '../feeds/kalshi-btc15m.js';

const KALSHI_API_BASE =
  process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com/trade-api/v2';

// 15s while a window is live. The whole market IS the burst window, so the
// commodity engines' EXPIRATION_BURST_WINDOW_MS pattern is deliberately NOT
// used here — there is nothing to burst toward.
const ACTIVE_INTERVAL_MS = Number(process.env.METALS_15M_INTERVAL_MS || 15_000);
// Gold runs on its OWN 5 s timer (GOLD_EDGE_15M_A_PLUS B1, 2026-12-14). Each metal
// has its own timer now, so a slow Kalshi call for one never delays the others.
const GOLD_INTERVAL_MS = Number(process.env.METALS_15M_GOLD_INTERVAL_MS || 5_000);
// When nothing is listed (weekends / holidays) back off hard. Metals hours are
// Kalshi's call, not NYSE's, so we re-check on this timer rather than guessing
// a calendar.
const IDLE_INTERVAL_MS = Number(process.env.METALS_15M_IDLE_INTERVAL_MS || 5 * 60_000);
// SILVER U2(b), 2026-12-14: a failed run used to fall back to IDLE_INTERVAL_MS (5 min)
// — a single Kalshi 429 or timeout blanked the board for a third of a window. It now
// retries in 15 s, and the engine never idles while a window is open or one opens
// within PRE_OPEN_WINDOW_MS (fetchWindows lists 40 min of closes, so a window opening
// inside 20 min is always visible to this check).
const RETRY_INTERVAL_MS = Number(process.env.METALS_15M_RETRY_MS || 15_000);
const PRE_OPEN_WINDOW_MS = 20 * 60_000;
// Observations (fifteen_min_shadow_ticks) and settle captures keep the 15 s cadence
// they always had, whatever the metal's tick: B1 speeds up the payload only. The
// 1 s slack absorbs timer jitter so a 15 s metal never skips every other tick.
const CAPTURE_EVERY_MS = 15_000;
const CAPTURE_SLACK_MS = 1_000;
// B2: while the capture socket has a live book for the open window (and its strike is
// known), the REST listing is re-read only this often — the book comes from the socket.
// That is what keeps gold's 5 s clock from becoming 12 Kalshi REST calls a minute.
const DISCOVERY_TTL_MS = Number(process.env.METALS_15M_DISCOVERY_TTL_MS || 15_000);
// U2(a): tick counts by quality, logged once an hour per metal.
const QUALITY_LOG_EVERY_MS = 60 * 60_000;

const ENABLED = process.env.METALS_15M_ENABLED !== '0';

// Quadratic taker fee: 0.07 * P * (1-P) per contract at multiplier 1 (verified
// on the series object 2026-08-05 — fee_type/fee_multiplier live on the SERIES,
// not the market). 1.75c at 50c, 0.63c at 90c.
const FEE_COEFFICIENT = 0.07;

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

// Spot older than this and we refuse to price rather than guess — parity with
// crypto-15m.js. A frozen Pyth feed must never produce a fair value: the
// 2026-08-26 Hermes outage pinned metals spot for 28 hours and the engine
// kept pricing off it.
const MAX_SPOT_AGE_S = 60;

/**
 * How close to a window's close we start recording our own spot, in seconds.
 *
 * Kalshi settles on the close of the 1-minute candle that ENDS at the window
 * close, so the read we want is the last one before that instant. The loop ticks
 * every ~15s while a window is live, so 25s guarantees at least one capture and
 * usually two; the later (closer) one overwrites the earlier — see
 * recordSettlementSpotCapture. Widening this does not improve the estimate, it
 * just stores an earlier read that then gets overwritten anyway.
 */
const SETTLE_CAPTURE_LEAD_S = 25;

// modelVersion (PMP PREDICTIVE_LOOPS_2026-12-27 H1): stamped on every fifteen_min_settles row this engine writes,
// so a new engine starts its own record against the market the day it deploys. BUMP IT on any change to how the
// fair value is computed (sigma source, clock, spot source, the fair formula) — a tuning-only change keeps it.
// The id names the day the current method went live. The first stamp on a window wins (the RPC coalesces).
export const METALS = {
  gold: {
    commodity: 'gold',
    series: 'KXGOLD15M',
    slug: 'gold-edge-15m',
    pythSymbol: 'XAU/USD',
    label: 'Gold',
    activeIntervalMs: GOLD_INTERVAL_MS,
    modelVersion: 'gold15m-2026-12-15',
  },
  silver: {
    commodity: 'silver',
    series: 'KXSILVER15M',
    slug: 'silver-edge-15m',
    pythSymbol: 'XAG/USD',
    label: 'Silver',
    activeIntervalMs: ACTIVE_INTERVAL_MS,
    modelVersion: 'silver15m-2026-12-15',
  },
  // WTI asks for the proxy's LOGICAL symbol, never a contract id or a vendor
  // symbol: src/feeds/wti-proxy.js owns the source AND the roll (it measures the
  // basis against Kalshi's own settle prints instead of guessing the month).
  //
  // Kalshi names `Commodities.Index.PYTHOIL/USD` for this series; it is not
  // publicly readable. `Commodities.USOILSPOT` — the obvious-looking CFD —
  // reproduced 49.7% of verdicts in the 2026-08 study, i.e. a coin flip. Do not
  // "simplify" this to a spot CFD.
  wti: {
    commodity: 'wti',
    series: 'KXWTI15M',
    slug: 'wti-edge-15m',
    pythSymbol: WTI_PROXY_SYMBOL,
    label: 'WTI',
    activeIntervalMs: ACTIVE_INTERVAL_MS,
    modelVersion: 'wti15m-proxy-2026-09-28',
  },
};

/** Symbols the 15-minute engines need polled. index.js unions these into the
 *  Pyth subscription list — they are NOT derivable from enabledCommodities. */
export const METALS_15M_SYMBOLS = Object.values(METALS).map((m) => m.pythSymbol);

const state = {
  ticks: 0,
  writes: 0,
  observations: 0,
  graded: 0,
  lastRunAt: null,
  lastErrorAt: null,
  lastError: null,
  lastSweepAt: null,
  timer: null, // legacy single timer (unused since per-metal timers; kept for stop())
  timers: {}, // commodity → timeout
  sweepTimer: null,
  perMetal: {},
  // U2(a): { [commodity]: { ticks, obs, [quality]: n } } for the current hour, and the
  // last completed hour's copy for /health.
  quality: {},
  qualityLastHour: null,
  qualitySince: Date.now(),
  lastCaptureAt: {}, // commodity → ms of the last observation write
  lastSettleCaptureAt: {}, // commodity → ms of the last settle-spot capture
  signalSent: {}, // commodity → market ticker whose signal capture already landed
  discovery: {}, // series → { at, markets } (B2 REST cache)
  bookSource: {}, // commodity → { ws, rest } tick counts, for /health
};

/**
 * Pure: can a cached REST listing be reused at `now`? Only while it is young, still has the
 * open window, that window's strike is locked, and the socket has its book.
 */
export function discoveryReusable(cache, now, hasLiveTop, ttlMs = DISCOVERY_TTL_MS) {
  if (!cache || !(now - cache.at < ttlMs)) return false;
  const { active } = classifyWindows(cache.markets, now);
  if (!active || numOrNull(active.floor_strike) === null) return false;
  return hasLiveTop(active.ticker);
}

// ── loop timing (pure, exported for tests) ───────────────────────────────────

/**
 * How long until a metal's next run. `outcome` is what the run just saw:
 *   'active'  — a window is open            → the metal's active interval
 *   'between' / 'closed' — nothing open     → active interval if the next listed
 *               window opens within PRE_OPEN_WINDOW_MS, else idle (never sleeping
 *               past that window's open)
 *   'error'   — the run failed              → RETRY_INTERVAL_MS
 */
export function nextDelayMs({
  outcome,
  nextOpenMs = null,
  now = Date.now(),
  activeMs = ACTIVE_INTERVAL_MS,
  idleMs = IDLE_INTERVAL_MS,
  retryMs = RETRY_INTERVAL_MS,
  preOpenMs = PRE_OPEN_WINDOW_MS,
}) {
  if (outcome === 'error') return retryMs;
  if (outcome === 'active') return activeMs;
  if (Number.isFinite(nextOpenMs)) {
    const until = nextOpenMs - now;
    if (until <= preOpenMs) return activeMs;
    return Math.max(activeMs, Math.min(idleMs, until - preOpenMs));
  }
  return idleMs;
}

/** Pure: is a capture due, given the last one's time? (CAPTURE_EVERY_MS with slack.) */
export function captureDue(lastMs, now, everyMs = CAPTURE_EVERY_MS, slackMs = CAPTURE_SLACK_MS) {
  return lastMs == null || now - lastMs >= everyMs - slackMs;
}

/** Pure: count one tick of `quality` (plus whether an observation was written). Mutates. */
export function bumpQuality(counts, commodity, quality, { observed = false } = {}) {
  const c = (counts[commodity] ??= { ticks: 0, obs: 0 });
  c.ticks += 1;
  c[quality] = (c[quality] ?? 0) + 1;
  if (observed) c.obs += 1;
  return counts;
}

/** Pure: one log line per metal, e.g. `silver ticks=240 obs=60 ok=200 error=2`. */
export function formatQualityCounts(counts) {
  return Object.entries(counts).map(([commodity, c]) => {
    const { ticks, obs, ...q } = c;
    const parts = Object.entries(q)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`);
    return `${commodity} ticks=${ticks} obs=${obs} ${parts.join(' ')}`.trim();
  });
}

function maybeLogQuality(now = Date.now()) {
  if (now - state.qualitySince < QUALITY_LOG_EVERY_MS) return;
  const mins = Math.round((now - state.qualitySince) / 60_000);
  for (const line of formatQualityCounts(state.quality)) {
    console.log(`[metals-15m] tick-quality ${mins}m ${line}`);
  }
  state.qualityLastHour = { since: new Date(state.qualitySince).toISOString(), counts: state.quality };
  state.quality = {};
  state.qualitySince = now;
}

let stopRequested = false;

registerFeed('metals_15m_engine');
if (ENABLED) markFeedRequired('metals_15m_engine', { maxStaleMs: 15 * 60_000 });

// ── field-shape helpers ──────────────────────────────────────────────────────
// These series ship the new *_dollars / *_fp string shape, but older markets
// use yes_bid/yes_ask numbers. Operational Rules mandate handling both.

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Price in CENTS from either the *_dollars string or the legacy cent number.
 *  Kalshi sends the STRING '0.0000' (and '1.0000' on the far side) for a side
 *  with no quote — a sentinel, not a price (see the KXNFL props incident,
 *  2026-08-29: '0.0000' is truthy and parses to 0). Both shapes return null
 *  here so a one-sided book yields mid === null and nothing downstream can
 *  mistake an empty side for a 0c or 100c quote. */
export function priceCents(market, side) {
  const dollars = numOrNull(market?.[`${side}_dollars`]);
  if (dollars !== null) {
    return dollars > 0 && dollars < 1 ? Math.round(dollars * 100) : null;
  }
  const cents = numOrNull(market?.[side]);
  if (cents === null) return null;
  return cents > 0 && cents < 100 ? cents : null;
}

/** Size/volume from *_fp string or legacy numeric. */
export function fpNum(market, base) {
  const fp = numOrNull(market?.[`${base}_fp`]);
  if (fp !== null) return fp;
  return numOrNull(market?.[base]);
}

// ── fair value ───────────────────────────────────────────────────────────────

/**
 * P(settle >= K) for a lognormal spot with ZERO drift.
 *
 *   d = (ln(S/K) - sigma^2 * tau / 2) / (sigma * sqrt(tau))
 *   P(YES) = Phi(d)
 *
 * mu = 0 is a deliberate modelling choice, not an omission — see the module
 * header. tau is in YEARS because getShortHorizonStats returns an ANNUALIZED
 * sigma.
 *
 * Degenerate tau or sigma collapses to the honest indicator: with no time left
 * the contract is worth exactly whether spot cleared the strike.
 */
export function fairYes({ spot, strike, sigmaAnnual, tauYears }) {
  if (!(spot > 0) || !(strike > 0)) return null;
  const vol = sigmaAnnual > 0 ? sigmaAnnual * Math.sqrt(tauYears) : 0;
  if (!(vol > 1e-9) || !(tauYears > 0)) return spot >= strike ? 1 : 0;
  const d = (Math.log(spot / strike) - (sigmaAnnual ** 2 * tauYears) / 2) / vol;
  const p = normCdf(d);
  return Math.min(1, Math.max(0, p));
}

/** Quadratic taker fee in CENTS at probability p (0-1). */
export function feeCentsAt(p) {
  if (!(p >= 0 && p <= 1)) return null;
  return FEE_COEFFICIENT * p * (1 - p) * 100;
}

/**
 * The no-trade band, in percentage POINTS, around fair value: a round trip
 * (enter + exit) of quadratic fee plus half the quoted spread. Inside this
 * band there is nothing to do — which is the honest headline for this product
 * and the pre-emptive answer to "why isn't there a signal every window".
 */
export function feeBandPp({ fair, bidCents, askCents }) {
  const fee = feeCentsAt(fair);
  if (fee === null) return null;
  const roundTrip = 2 * fee;
  const halfSpread =
    bidCents !== null && askCents !== null && askCents >= bidCents
      ? (askCents - bidCents) / 2
      : 0;
  return roundTrip + halfSpread;
}

// ── discovery ────────────────────────────────────────────────────────────────

/**
 * One call per series per tick. The close-timestamp window returns exactly the
 * live window plus the next listed one, which is all the payload needs — and
 * it structurally cannot hit the banned `status=open&limit=200` shape that
 * returns thousands of zero-volume rows.
 */
export async function fetchWindows(series, { now = Date.now(), timeoutMs = 15_000 } = {}) {
  const nowS = Math.floor(now / 1000);
  const url =
    `${KALSHI_API_BASE}/markets?series_ticker=${encodeURIComponent(series)}` +
    `&min_close_ts=${nowS}&max_close_ts=${nowS + 2400}&limit=20`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'pmp-ingestion/1.0' },
    });
    if (!res.ok) {
      // status + Retry-After ride on the error so fifteen-min-board.js can tell a
      // 404 (series not listed) and a 429 (back off) from an outage.
      const err = new Error(`kalshi ${series} HTTP ${res.status}`);
      err.status = res.status;
      err.retryAfter = res.headers.get('retry-after');
      throw err;
    }
    const json = await res.json();
    return Array.isArray(json?.markets) ? json.markets : [];
  } finally {
    clearTimeout(t);
  }
}

/** Split the listed markets into the live window and the next one up. */
export function classifyWindows(markets, now = Date.now()) {
  let active = null;
  let next = null;
  for (const m of markets) {
    const open = Date.parse(m.open_time);
    const close = Date.parse(m.close_time);
    if (!Number.isFinite(open) || !Number.isFinite(close)) continue;
    if (open <= now && now < close) {
      if (!active || close < Date.parse(active.close_time)) active = m;
    } else if (open > now) {
      if (!next || open < Date.parse(next.open_time)) next = m;
    }
  }
  return { active, next };
}

// ── payload ──────────────────────────────────────────────────────────────────

export function buildPayload(cfg, { markets, spot, stats, now = Date.now(), liveTop = null }) {
  const { active, next } = classifyWindows(markets, now);
  const nowIso = new Date(now).toISOString();

  const nextWindow = next
    ? { open: next.open_time, close: next.close_time, strike_locks_at: next.open_time }
    : null;

  // Nothing live and nothing listed => Kalshi has gone dark (weekend/holiday).
  // Metals run ~24/5 and the calendar is Kalshi's call, so this is derived from
  // the series' own listings, never from NYSE hours.
  if (!active) {
    return {
      as_of: nowIso,
      stale: false,
      data: {
        commodity: cfg.commodity,
        label: cfg.label,
        series: cfg.series,
        market_closed: true,
        quality: nextWindow ? 'between_windows' : 'closed',
        window: null,
        strike: null,
        spot: spot?.price ?? null,
        spot_age_s: spot ? Math.max(0, (now - spot.publishTimeMs) / 1000) : null,
        sigma_15m: stats?.sigma_annual ?? null,
        fair_yes: null,
        book: null,
        fee_band_pp: null,
        divergence_pp: null,
        next_window: nextWindow,
      },
      _raw: [],
    };
  }

  const closeMs = Date.parse(active.close_time);
  const openMs = Date.parse(active.open_time);
  const tauYears = Math.max(0, (closeMs - now) / 1000) / SECONDS_PER_YEAR;
  const strike = numOrNull(active.floor_strike);

  // B2: the capture socket's book when it has one for this market (fresher than a REST
  // read), else the REST listing's quote. Same whole-cent rounding either way.
  const bookSource = liveTop ? 'ws' : 'rest';
  const bid = liveTop ? liveTop.yesBid : priceCents(active, 'yes_bid');
  const ask = liveTop ? liveTop.yesAsk : priceCents(active, 'yes_ask');
  const mid = bid !== null && ask !== null ? (bid + ask) / 2 : null;

  const sigma = stats?.sigma_annual ?? null;
  // short-horizon-vol reports which rail the estimate landed on:
  // 'pyth_short_horizon' for a real measurement, 'clamped_high'/'clamped_low'
  // when it was pinned into [SIGMA_MIN, SIGMA_MAX].
  const sigmaSource = stats?.source ?? null;
  // Research only — see short-horizon-vol's note. Never priced off.
  const sigmaRaw = stats?.sigma_annual_raw ?? null;
  const spotPrice = spot?.price ?? null;
  const spotAgeS = spot ? Math.max(0, (now - spot.publishTimeMs) / 1000) : null;

  const spotFresh = spotAgeS !== null && spotAgeS <= MAX_SPOT_AGE_S;
  const fair =
    strike !== null && spotPrice !== null && sigma !== null && spotFresh
      ? fairYes({ spot: spotPrice, strike, sigmaAnnual: sigma, tauYears })
      : null;

  const band = fair !== null ? feeBandPp({ fair, bidCents: bid, askCents: ask }) : null;
  const divergence = fair !== null && mid !== null ? fair * 100 - mid : null;

  // Quality ladder, in crypto-15m.js order: stale_spot is checked BEFORE
  // sigma's `warming` — a dead feed must not present as a 5-minute warm-up.
  // `warming` is the cold-buffer contract: short-horizon-vol needs 30 ticks at
  // 10s = ~5 min after a redeploy before sigma is non-null. Surface it rather
  // than silently publishing a strike-only card.
  //
  // ⛔ A CLAMPED SIGMA IS NOT AN 'ok' SIGMA. short-horizon-vol pins its estimate
  // into [SIGMA_MIN, SIGMA_MAX] and records which, but nothing carried that out
  // of the module — so on 2026-09-10 wti published `sigma_15m: 5` (exactly
  // SIGMA_MAX, i.e. 500% annualized) alongside `quality: "ok"`, and every
  // consumer read a fair value computed on a CEILING as a measurement. The
  // clamp is a sanity rail, not an estimate; a surface that cannot tell the
  // difference is asserting a confidence it does not have.
  // ⛔ ONLY THE SIGMA RAILS COUNT — NOT THE DRIFT ONE.
  //
  // short-horizon-vol reports four clamp sources and they do not mean the same
  // thing here. `clamped_high`/`clamped_low` pin SIGMA, which is the number
  // this engine actually prices with. `clamped_mu_high`/`clamped_mu_low` pin
  // MU, and short-horizon-vol's own comment says MU_CAP is "~30x too tight for
  // intra-hour momentum" and hands consumers `mu_annual_raw` instead — so a mu
  // clamp is both EXPECTED and irrelevant to metals-15m, which passes only
  // sigmaAnnual to fairYes and never reads mu at all.
  //
  // Caught in production 2026-09-10 by the very field this commit added: a
  // first pass matched `clamped_` as a prefix and demoted gold and silver to
  // 'sigma_clamped' while their sigmas were a healthy 0.146 and 0.184. Flagging
  // a good estimate is the same class of error as not flagging a bad one.
  const sigmaClamped = sigmaSource === 'clamped_high' || sigmaSource === 'clamped_low';

  // ⛔ 'warming' MUST MEAN WARMING. The public page told readers the estimate was
  // "still filling after an engine restart — usually within about five minutes"
  // while it had been null for ~9.7 HOURS with no restart (2026-09-10). A
  // warm-up message over a stalled engine is a lie the reader cannot check, and
  // it is the opposite of what this site sells.
  //
  // The engine can tell the two apart and the page cannot: a buffer BELOW
  // MIN_TICKS_FOR_RV is genuinely filling; a buffer at or above it that still
  // yields no sigma is stalled — the estimate is being rejected, not awaited.
  const buf = bufferStats()[cfg.commodity] ?? null;
  const genuinelyFilling = buf === null || buf.belowMinTicks === true;

  let quality = 'ok';
  if (strike === null) quality = 'no_strike';
  else if (spotPrice === null || !spotFresh) quality = 'stale_spot';
  else if (sigma === null) quality = genuinelyFilling ? 'warming' : 'sigma_unavailable';
  else if (sigmaClamped) quality = 'sigma_clamped';

  return {
    as_of: nowIso,
    stale: false,
    data: {
      commodity: cfg.commodity,
      label: cfg.label,
      series: cfg.series,
      market_closed: false,
      quality,
      window: {
        ticker: active.ticker,
        event_ticker: active.event_ticker,
        open: active.open_time,
        close: active.close_time,
        seconds_remaining: Math.max(0, Math.round((closeMs - now) / 1000)),
        elapsed_pct:
          closeMs > openMs
            ? Math.min(100, Math.max(0, ((now - openMs) / (closeMs - openMs)) * 100))
            : null,
      },
      strike,
      spot: spotPrice,
      spot_age_s: spotAgeS,
      sigma_15m: sigma,
      // Which rail, if any, the estimate is sitting on — 'pyth_short_horizon'
      // when it is a real measurement. Consumers must be able to tell.
      sigma_source: sigmaSource,
      /** Unclamped estimate, for calibrating the band. NOT a price input. */
      sigma_15m_raw: sigmaRaw,
      // Buffer depth, so a consumer can say WHY there is no estimate rather
      // than guessing at a duration it cannot see.
      sigma_ticks: buf?.nTicks ?? null,
      sigma_ticks_required: buf?.minTicksForRv ?? null,
      fair_yes: fair,
      book: {
        yes_bid: bid,
        yes_ask: ask,
        mid,
        volume_fp: fpNum(active, 'volume'),
        oi_fp: fpNum(active, 'open_interest'),
        source: bookSource,
      },
      fee_band_pp: band,
      divergence_pp: divergence,
      // Actionable ONLY as an educational overlay until the shadow record
      // clears the promotion gate (spec §6). Never minted into tool_picks.
      divergence_beyond_band:
        divergence !== null && band !== null ? Math.abs(divergence) > band : null,
      next_window: nextWindow,
    },
    _raw: [],
  };
}

// ── run loop ─────────────────────────────────────────────────────────────────

/**
 * One run for ONE metal: fetch its windows, write its payload, record its captures.
 * Returns what the scheduler needs: { written, outcome, nextOpenMs }.
 */
export async function runMetalOnce(cfg, { now = Date.now() } = {}) {
  if (!ENABLED) return { written: 0, outcome: 'closed', nextOpenMs: null };
  state.ticks += 1;
  state.lastRunAt = new Date(now).toISOString();
  let written = 0;
  let outcome = 'error';
  let nextOpenMs = null;
  let observed = false;
  let quality = 'error';
  try {
    const hasLiveTop = (ticker) => getMetalsLiveTop(ticker) != null;
    const cached = state.discovery[cfg.series];
    let markets;
    if (discoveryReusable(cached, now, hasLiveTop)) {
      markets = cached.markets;
    } else {
      markets = await fetchWindows(cfg.series, { now });
      state.discovery[cfg.series] = { at: now, markets };
    }
    const { active: activeMkt } = classifyWindows(markets, now);
    const liveTop = activeMkt ? getMetalsLiveTop(activeMkt.ticker) : null;
    const bs = (state.bookSource[cfg.commodity] ??= { ws: 0, rest: 0 });
    if (activeMkt) bs[liveTop ? 'ws' : 'rest'] += 1;
    const spot = getPrice(cfg.pythSymbol);
    const stats = getShortHorizonStats(cfg.commodity, { lookbackMin: 15, now: new Date(now) });
    const envelope = buildPayload(cfg, { markets, spot, stats, now, liveTop });

    await upsertWidgetPayloads(cfg.slug, publicEnvelope(envelope), ['hero']);
    written += 1;

    // Internal shape (carries the spot) — for the captures below only.
    const d = envelope.data;
    latestReference[cfg.commodity] =
      !d.market_closed && d.strike != null
        ? { price: d.strike, windowOpen: d.window?.open ?? null, at: now }
        : null;
    // Our own read at the settling instant — the other half of the
    // settlement-fidelity comparison against Kalshi's published
    // `expiration_value`. Deliberately NOT in the settle sweep: that grades
    // windows which may have closed hours earlier, so getPrice() there would
    // store today's spot against an old settle. Failure is swallowed for the
    // same reason as the shadow record below — the tool page is the product.
    if (
      !d.market_closed &&
      d.window?.close &&
      d.spot != null &&
      d.spot_age_s != null &&
      d.spot_age_s <= MAX_SPOT_AGE_S &&
      d.window.seconds_remaining != null &&
      d.window.seconds_remaining <= SETTLE_CAPTURE_LEAD_S &&
      // Same ~15 s cadence as before B1, whatever this metal's tick (the later
      // capture still overwrites the earlier one).
      captureDue(state.lastSettleCaptureAt[cfg.commodity], now)
    ) {
      state.lastSettleCaptureAt[cfg.commodity] = now;
      try {
        await recordSettlementSpotCapture({
          commodity: cfg.commodity,
          series: cfg.series,
          eventTicker: d.window.event_ticker,
          marketTicker: d.window.ticker,
          windowCloseAt: d.window.close,
          ourSpot: d.spot,
          spotAgeS: d.spot_age_s,
          leadS: d.window.seconds_remaining,
          kind: 'settle',
        });
      } catch (err) {
        console.warn(
          `[metals-15m] ${cfg.commodity} settle-spot capture failed: ${(err?.message || err).toString().slice(0, 200)}`,
        );
      }
    }

    // The SIGNAL capture — the first tick this window's divergence clears its
    // own fee band, i.e. the moment someone acting on this tool would buy.
    //
    // ⛔ RECORDS THE EXECUTABLE BOOK, not the mid. Every edge figure we have
    // for this tool is measured against the mid, and you cannot trade the mid.
    // Measured 2026-09-08 over 2,086 graded windows per metal: the flagged
    // side wins 55.2% (gold) / 54.0% (silver) and STILL loses money at the mid
    // (−0.35c / −1.34c per contract). The real fill is the ask, so the honest
    // number is worse — and yes_bid/yes_ask were never persisted for metals,
    // so it has never been measurable. This is that measurement.
    //
    // Insert-only (ignoreDuplicates on the signal kind): the first qualifying
    // tick is the entry a trader could actually have taken.
    if (
      !d.market_closed &&
      d.window?.close &&
      d.fair_yes != null &&
      d.divergence_pp != null &&
      d.fee_band_pp != null &&
      Math.abs(d.divergence_pp) > d.fee_band_pp &&
      d.book?.yes_bid != null &&
      d.book?.yes_ask != null &&
      // Once landed for this market, don't re-send it every tick (the insert is
      // ignoreDuplicates anyway; this only saves the round trip at gold's 5 s).
      state.signalSent[cfg.commodity] !== d.window.ticker
    ) {
      try {
        await recordSettlementSpotCapture({
          commodity: cfg.commodity,
          series: cfg.series,
          kind: 'signal',
          eventTicker: d.window.event_ticker,
          marketTicker: d.window.ticker,
          windowCloseAt: d.window.close,
          ourSpot: d.spot,
          spotAgeS: d.spot_age_s,
          leadS: d.window.seconds_remaining,
          yesBidCents: d.book.yes_bid,
          yesAskCents: d.book.yes_ask,
          midCents: d.book.mid,
          strike: d.strike,
          fair: d.fair_yes,
          tauS: d.window.seconds_remaining,
        });
        state.signalSent[cfg.commodity] = d.window.ticker;
      } catch (err) {
        console.warn(
          `[metals-15m] ${cfg.commodity} signal capture failed: ${(err?.message || err).toString().slice(0, 200)}`,
        );
      }
    }

    // Phase 2: accumulate the shadow record. Only once fair value is real —
    // a `warming` tick has no model number to grade, and writing one would
    // put a null-fair row in the graded table.
    // ⛔ 'sigma_clamped' ROWS MUST BE RECORDED TOO — excluding them would
    // blind the very research this record exists for. They carry a real
    // fair_yes (computed on the rail) so they are gradeable, and they are
    // precisely the population the band needs calibrating against. Before
    // quality gained that value these rows read 'ok' and WERE recorded;
    // narrowing the gate silently would have dropped them.
    const gradeable = d.quality === 'ok' || d.quality === 'sigma_clamped';
    if (
      !d.market_closed &&
      gradeable &&
      d.fair_yes != null &&
      d.book?.mid != null &&
      captureDue(state.lastCaptureAt[cfg.commodity], now)
    ) {
      state.lastCaptureAt[cfg.commodity] = now;
      try {
        await recordFifteenMinObservation({
          commodity: cfg.commodity,
          series: cfg.series,
          eventTicker: d.window.event_ticker,
          marketTicker: d.window.ticker,
          windowOpen: d.window.open,
          windowClose: d.window.close,
          strike: d.strike,
          midCents: d.book.mid,
          fair: d.fair_yes,
          sigma: d.sigma_15m,
          sigmaRaw: d.sigma_15m_raw,
          divergencePp: d.divergence_pp,
          bandPp: d.fee_band_pp,
          tauS: d.window.seconds_remaining,
          volumeFp: d.book.volume_fp,
          oiFp: d.book.oi_fp,
          // Already in hand (built above, already sent to settlement_spot_captures);
          // the RPC snapshots them at t5 exactly as it does mid/fair/sigma.
          yesBidCents: d.book.yes_bid,
          yesAskCents: d.book.yes_ask,
          modelVersion: cfg.modelVersion,
        });
        state.observations += 1;
        observed = true;
      } catch (err) {
        // Shadow logging must never take the payload writer down with it —
        // the tool page is the product, the shadow record is research.
        console.warn(
          `[metals-15m] ${cfg.commodity} observation failed: ${(err?.message || err).toString().slice(0, 200)}`,
        );
      }
    }
    state.perMetal[cfg.commodity] = {
      quality: envelope.data.quality,
      marketClosed: envelope.data.market_closed,
      fairYes: envelope.data.fair_yes,
      at: envelope.as_of,
    };
    quality = envelope.data.quality;
    outcome = envelope.data.market_closed ? (envelope.data.next_window ? 'between' : 'closed') : 'active';
    const nextOpen = envelope.data.next_window?.open ? Date.parse(envelope.data.next_window.open) : NaN;
    nextOpenMs = Number.isFinite(nextOpen) ? nextOpen : null;
  } catch (err) {
    state.lastErrorAt = new Date().toISOString();
    state.lastError = (err?.message || String(err)).slice(0, 240);
    console.warn(`[metals-15m] ${cfg.commodity} tick failed: ${state.lastError}`);
  }
  bumpQuality(state.quality, cfg.commodity, quality, { observed });
  maybeLogQuality(now);

  state.writes += written;
  if (written > 0) {
    recordTick('metals_15m_engine');
    setFeedStatus('metals_15m_engine', { connected: true, lastError: null });
  } else {
    setFeedStatus('metals_15m_engine', { connected: false, lastError: state.lastError });
  }
  return { written, outcome, nextOpenMs };
}

/** Every metal once, in sequence — the pre-2026-12-14 entry point, kept for callers/tests. */
export async function runMetals15mOnce({ now = Date.now() } = {}) {
  if (!ENABLED) return { written: 0, skipped: 'METALS_15M_ENABLED=0' };
  let written = 0;
  let anyActive = false;
  for (const cfg of Object.values(METALS)) {
    const r = await runMetalOnce(cfg, { now });
    written += r.written;
    if (r.outcome === 'active') anyActive = true;
  }
  return { written, anyActive };
}

function scheduleMetal(cfg, delayMs) {
  if (stopRequested) return;
  state.timers[cfg.commodity] = setTimeout(async () => {
    let r = { outcome: 'error', nextOpenMs: null };
    try {
      r = await runMetalOnce(cfg);
    } catch {
      /* runMetalOnce logs its own failures */
    }
    scheduleMetal(
      cfg,
      nextDelayMs({ outcome: r.outcome, nextOpenMs: r.nextOpenMs, activeMs: cfg.activeIntervalMs ?? ACTIVE_INTERVAL_MS }),
    );
  }, delayMs);
}

// Settle sweep runs on its own slower timer: a window is finalized within
// ~5 minutes of close (settlement_timer_seconds is 1, but Kalshi's status
// transition is not instant), and the sweep is idempotent, so 5 minutes is
// ample and keeps the extra Kalshi calls to ~576/day across both series.
const SWEEP_INTERVAL_MS = Number(process.env.METALS_15M_SWEEP_MS || 5 * 60_000);

function scheduleSweep() {
  if (stopRequested) return;
  state.sweepTimer = setTimeout(async () => {
    try {
      await sweepSettles();
      state.lastSweepAt = new Date().toISOString();
    } catch {
      /* already logged */
    }
    scheduleSweep();
  }, SWEEP_INTERVAL_MS);
}

export function bootstrapMetals15m() {
  if (!ENABLED) return;
  // 40s — after the macro (15s), Gamma (20s) and Polymarket US (35s)
  // bootstraps, and far enough in that the Pyth buffer has begun filling.
  // One timer per metal (B1): staggered 1 s apart so their Kalshi calls never
  // land in the same instant.
  Object.values(METALS).forEach((cfg, i) => {
    setTimeout(() => scheduleMetal(cfg, 0), 40_000 + i * 1_000);
  });
  // 90s — after the first payload tick, so the first sweep has something to
  // grade against on a warm restart.
  setTimeout(() => {
    sweepSettles()
      .then(() => {
        state.lastSweepAt = new Date().toISOString();
      })
      .catch(() => {});
    scheduleSweep();
  }, 90_000);
}

export function stopMetals15m() {
  stopRequested = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  for (const [k, t] of Object.entries(state.timers)) {
    clearTimeout(t);
    delete state.timers[k];
  }
  if (state.sweepTimer) {
    clearTimeout(state.sweepTimer);
    state.sweepTimer = null;
  }
}

/**
 * The row that is actually WRITTEN (widget_payloads is anon-readable): the raw spot
 * is removed and replaced by the side of Kalshi's locked reference it sits on.
 * `spot_age_s` (freshness, not a price) stays. Pure; buildPayload keeps returning
 * the internal shape the settle/signal captures need.
 */
export function publicEnvelope(envelope) {
  const { spot, ...rest } = envelope.data;
  return {
    ...envelope,
    data: {
      ...rest,
      above_reference:
        spot != null && rest.strike != null && spot > 0 ? spot >= rest.strike : null,
    },
  };
}

/** Kalshi's locked reference per metal, for public alert surfaces (Discord, /health). */
const latestReference = {};

/**
 * The open 15-minute window's locked reference (Kalshi floor_strike), or null when no
 * window is open / the read is older than 20 minutes. This — not the engine's spot — is
 * the gold/silver price any public surface prints.
 */
export function getMetals15mReference(commodity, now = Date.now()) {
  const r = latestReference[commodity];
  if (!r || now - r.at > 20 * 60_000) return null;
  return r;
}

export function getMetals15mState() {
  return {
    enabled: ENABLED,
    ticks: state.ticks,
    writes: state.writes,
    observations: state.observations,
    graded: state.graded,
    lastRunAt: state.lastRunAt,
    lastSweepAt: state.lastSweepAt,
    lastErrorAt: state.lastErrorAt,
    lastError: state.lastError,
    perMetal: state.perMetal,
    // U2(a): ticks by quality per metal — the current hour so far and the last full one.
    qualityThisHour: { since: new Date(state.qualitySince).toISOString(), counts: state.quality },
    qualityLastHour: state.qualityLastHour,
    // B2: ticks priced off the capture socket's book vs the REST listing, since boot.
    bookSource: state.bookSource,
    intervalsMs: Object.fromEntries(
      Object.values(METALS).map((m) => [m.commodity, m.activeIntervalMs ?? ACTIVE_INTERVAL_MS]),
    ),
  };
}

// ── Phase 2: settle capture ──────────────────────────────────────────────────
//
// A window we observed becomes a GRADED row once Kalshi finalizes it. Kalshi
// publishes `expiration_value` — the settlement price it actually resolved on —
// so we grade against that rather than reconstructing settlement from our own
// spot feed. Reconstructing it would only ever measure Kalshi's resolver, which
// is a different (and far less useful) question than "is our signal any good".
//
// The sweep is idempotent: finalize_fifteen_min_settle only writes where
// result IS NULL, so re-scanning a lookback window costs nothing.

/** Map a finalized Kalshi market to its settle fields. */
export function parseSettled(market) {
  const result = String(market?.result || '').toLowerCase();
  if (result !== 'yes' && result !== 'no') return null;
  return {
    eventTicker: market.event_ticker,
    settlePx: numOrNull(market.expiration_value),
    result,
    volumeFp: fpNum(market, 'volume'),
    oiFp: fpNum(market, 'open_interest'),
  };
}

export async function sweepSettles({ now = Date.now(), timeoutMs = 20_000 } = {}) {
  let graded = 0;
  for (const cfg of Object.values(METALS)) {
    try {
      const pending = await fetchUngradedFifteenMinWindows(cfg.commodity);
      if (pending.length === 0) continue;

      // One paged call per series covering the pending span, rather than one
      // request per window.
      const oldest = pending.reduce(
        (min, p) => Math.min(min, Date.parse(p.window_close_at)),
        now,
      );
      const url =
        `${KALSHI_API_BASE}/markets?series_ticker=${encodeURIComponent(cfg.series)}` +
        `&status=settled&min_close_ts=${Math.floor(oldest / 1000) - 60}` +
        `&max_close_ts=${Math.floor(now / 1000)}&limit=200`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      let markets = [];
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'pmp-ingestion/1.0' },
        });
        if (!res.ok) throw new Error(`kalshi settled ${cfg.series} HTTP ${res.status}`);
        const json = await res.json();
        markets = Array.isArray(json?.markets) ? json.markets : [];
      } finally {
        clearTimeout(t);
      }

      const byEvent = new Map();
      for (const m of markets) {
        const parsed = parseSettled(m);
        if (parsed) byEvent.set(parsed.eventTicker, parsed);
      }

      for (const p of pending) {
        const s = byEvent.get(p.event_ticker);
        if (!s) continue;
        const didGrade = await finalizeFifteenMinSettle({
          commodity: cfg.commodity,
          eventTicker: s.eventTicker,
          settlePx: s.settlePx,
          result: s.result,
          volumeFp: s.volumeFp,
          oiFp: s.oiFp,
        });
        if (didGrade) graded += 1;
      }
    } catch (err) {
      state.lastErrorAt = new Date().toISOString();
      state.lastError = (err?.message || String(err)).slice(0, 240);
      console.warn(`[metals-15m] ${cfg.commodity} settle sweep failed: ${state.lastError}`);
    }
  }
  if (graded > 0) {
    state.graded += graded;
    console.log(`[metals-15m] graded ${graded} window(s)`);
  }
  return { graded };
}

export const __test__ = {
  FEE_COEFFICIENT,
  SECONDS_PER_YEAR,
  MAX_SPOT_AGE_S,
  numOrNull,
  ACTIVE_INTERVAL_MS,
  GOLD_INTERVAL_MS,
  IDLE_INTERVAL_MS,
  RETRY_INTERVAL_MS,
  PRE_OPEN_WINDOW_MS,
  CAPTURE_EVERY_MS,
};
