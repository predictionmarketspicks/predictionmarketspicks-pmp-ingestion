// Shared compute path for every commodity engine (silver/gold/oil/copper).
//
// Methodology (locked in CLAUDE.md):
//   - Kalshi YES implied prob: prefer mid for tight two-sided books, fall back
//     to last only with volume confirmation AND in-window
//   - IV smile: filter to in-window OTM strikes, plausible IV, then
//     np.interp-style clamped linear interpolation
//   - Risk-neutral P(S_T > K) via N(d2)
//
// All commodity-specific knobs (Kalshi series, ETF, Pyth symbol) come in via a
// `config` row from src/engine/commodities.js. Lift one knob, and you have a
// new commodity engine — that's the whole point of this module.
//
// Mirrors commodity_edge/src/edge.py — ports the Python methodology to JS while
// reusing Massive's server-side IV/Greeks (the Python path back-solves IV from
// Yahoo, which has known quantization issues; the engine doesn't).

import { probAboveStrike, probAboveStrikePhysical, probAboveTwap, yearFraction } from './options.js';
import { computeDealerGamma } from './gamma.js';
import { estimateDrift } from './drift.js';
import { warmVolCache, estimateVol, getRealizedVol20 } from './vol.js';
import { getShortHorizonStats } from './short-horizon-vol.js';
import { getCalibrationMap, applyCalibration, isCalibrationActive, getVarianceClock } from './calibration.js';
import { effectiveYearFraction, resolveVarianceClock } from './variance-clock.js';
import { applyEngineRules, ruleContext, downgradedTier } from './engine-rules.js';
import { commodityEntryRange } from './max-entry.js';
import {
  ENTRY_COST_FLOOR,
  MIN_EDGE_PP,
  MIN_EDGE_PP_NO,
  BTC_MU_SCALE,
  BTC_MU_CAP_ANNUAL,
  YES_FAVORITE_PRICE,
  MIN_EDGE_PP_YES_FAVORITE,
  YES_LONGSHOT_PRICE_MIN,
  MIN_VOL_FOR_LIVE_PRICE,
  MAX_BID_ASK_SPREAD,
  MAX_QUOTE_AGE_SEC,
  RISK_FREE_RATE,
  DIVIDEND_YIELD,
  fusedTier,
  confidenceTierInt,
  downgradeFusedTier,
  downgradeLegacyConfidence,
  FRED_DIVERGENCE_BP_THRESHOLD,
  FRED_MAX_AGE_HOURS,
  OPTION_QUALITY_MIN_VOLUME,
  OPTION_QUALITY_MIN_OI,
  KALSHI_MAX_SKEW_SECONDS,
  edgeImplausibleThreshold,
  EDGE_IMPLAUSIBLE_FLOOR_PP,
  EDGE_IMPLAUSIBLE_SIGMA_MULT,
  WATCH_EDGE_PP,
  BTC_MIN_SECONDS_TO_CLOSE,
  keepStrike,
} from './thresholds.js';
import { getChain, fetchPrevClose } from '../feeds/options-provider.js';
import { getPrice } from '../feeds/pyth.js';
// Public price for metals alerts/health = Kalshi's locked 15-minute reference, never
// the engine's spot quote (config.publicPriceSource). No cycle: metals-15m.js does not
// import this file.
import { getMetals15mReference } from './metals-15m.js';
import { getBrtiSpot } from '../feeds/brti-spot.js';
// Bitcoin's spot ladder is now ref/pub split — see the header of btc-spot.js.
// ⛔ The engine prices on `.ref` (the CF Benchmarks settlement index, OPRA-class)
// and WRITES `.pub` (the public exchange basket). Never the other way round.
import { getBtcSpot } from '../feeds/btc-spot.js';
import { WTI_FRONT_MONTH_SYMBOL } from '../feeds/pyth.js';
import { WTI_PROXY_SYMBOL, wtiProxyRawAt } from '../feeds/wti-proxy.js';

/** Oil snapshots run on a 5-min cadence, so a Pyth tick older than 10 min means
 *  the feed is dead rather than quiet. Falls through to Yahoo, never publishes. */
const PYTH_WTI_MAX_AGE_MS = 10 * 60 * 1000;

// ── Oil delta-bridge (OIL_EDGE_DEEP_DIVE_2026-11-09 U1) ──────────────────────
// The Yahoo named-month print is the right LEVEL (it is the contract KXWTI
// settles on; mean 0.07 miss vs the settle over 11 settles, 2026-09-28) but it
// is a 10-minute-delayed quote cached 5 minutes, so the engine priced a live
// Kalshi book off a 15-minute staircase: mean |spot − live| 27¢, p90 64¢ on a
// 50¢ strike step (461 paired snapshots, 30 d). The live WTI proxy the 15-min
// engine already runs (feeds/wti-proxy.js) has the right MOVE but, being a perp
// that rolls on its own schedule, the wrong level around a roll (index.js
// liveness note: mean 1.65 miss at the settle 09-11 → 09-25). So: level from
// Yahoo, move from the proxy —
//     spot = yahoo(t_q) + (proxy_raw(now) − proxy_raw(t_q)),  t_q = regularMarketTime.
// Raw (pre-basis) proxy on both legs so a re-anchor step cancels. A proxy that
// has not printed for OIL_BRIDGE_FROZEN_MS, no raw sample near t_q, or a move
// larger than OIL_BRIDGE_MAX_DELTA_FRAC (a bad print) ⇒ the raw Yahoo print is
// used unbridged, and config.maxSpotAgeMs demotes the tier as it does for a
// dead metals feed. The proxy never leaves the engine: spot_source names Yahoo
// and the contract, never the proxy's vendor.
const OIL_BRIDGE_FROZEN_MS = 120_000;
const OIL_BRIDGE_ANCHOR_GAP_MS = 60_000; // proxy polls every 10 s; tolerate a missed poll
const OIL_BRIDGE_MAX_DELTA_FRAC = 0.03;

/**
 * Pure. `anchor` = { price, publishTimeMs, source } (the Yahoo print);
 * `proxyNow` = getPrice(WTI_PROXY_SYMBOL) ({ price, rawPrice?, publishTimeMs });
 * `proxyAtAnchor` = the raw proxy read at anchor.publishTimeMs (number | null).
 * Returns the bridged spot { price, publishTimeMs, source: `${anchor.source}_bridged`,
 * bridge: { delta, anchorAgeS, proxyAgeS } } or null when the bridge cannot be trusted.
 */
export function bridgeOilSpot(anchor, { proxyNow, proxyAtAnchor, nowMs = Date.now(), frozenMs = OIL_BRIDGE_FROZEN_MS, maxDeltaFrac = OIL_BRIDGE_MAX_DELTA_FRAC } = {}) {
  if (!anchor || !(Number(anchor.price) > 0) || !Number.isFinite(anchor.publishTimeMs)) return null;
  if (!proxyNow || !Number.isFinite(proxyNow.publishTimeMs)) return null;
  const pNow = Number.isFinite(proxyNow.rawPrice) ? proxyNow.rawPrice : proxyNow.price;
  if (!(pNow > 0) || !(proxyAtAnchor > 0)) return null;
  const proxyAgeMs = nowMs - proxyNow.publishTimeMs;
  if (!(proxyAgeMs >= 0) || proxyAgeMs > frozenMs) return null;
  if (anchor.publishTimeMs > nowMs + 5_000) return null; // a print from the future is a clock fault
  const delta = pNow - proxyAtAnchor;
  if (!Number.isFinite(delta) || Math.abs(delta) > maxDeltaFrac * anchor.price) return null;
  const price = Math.round((anchor.price + delta) * 1e4) / 1e4;
  if (!(price > 0)) return null;
  return {
    price,
    publishTimeMs: proxyNow.publishTimeMs,
    source: `${anchor.source ?? 'yahoo'}_bridged`,
    bridge: {
      delta: Math.round(delta * 1e4) / 1e4,
      anchorAgeS: Math.round((nowMs - anchor.publishTimeMs) / 1000),
      proxyAgeS: Math.round(proxyAgeMs / 1000),
    },
  };
}

import { getOilSpot, getContractSpot } from '../feeds/yahoo-oil.js';
import { synthesizeWtiSpot } from '../feeds/uso-synthetic.js';
import { getFredDailyClose } from '../feeds/fred.js';
import { fetchEvent, getNextEvent, refetchEventMarkets } from '../feeds/kalshi-event.js';
import { getActiveSettleContract } from '../feeds/kalshi-series.js';
import { isOptionsMarketOpen } from '../feeds/massive.js';
import { recordGuardRejection, recordGuardOk } from '../observability/health.js';
import { postBotLog } from '../delivery/discord.js';

// Oil's continuous CL=F rung is the wrong month between the KXWTI roll and CL
// expiry, and oil sat on it for 15 days (2026-09-15 → 09-30) with nothing saying
// so. One #bot-logs line per episode once it has held the rung > 15 min; cleared
// when the contract-aware spot answers again.
const CONTINUOUS_ALERT_MS = 15 * 60 * 1000;
const continuousSince = new Map(); // commodity → ms the continuous rung was first used
const continuousAlerted = new Set();

function noteContinuousFallback(commodity, source) {
  const now = Date.now();
  if (!continuousSince.has(commodity)) continuousSince.set(commodity, now);
  const heldMs = now - continuousSince.get(commodity);
  if (heldMs <= CONTINUOUS_ALERT_MS || continuousAlerted.has(commodity)) return;
  continuousAlerted.add(commodity);
  postBotLog(
    `⚠️ ${commodity} spot has been on the continuous fallback (${source}) for ${Math.round(heldMs / 60000)} min — the contract-aware named-month spot is not answering. Edges near a roll may be priced off the wrong month.`,
  ).catch((err) => console.warn(`[${commodity}] fallback alert post failed: ${err?.message || err}`));
}

/**
 * Flags that force a non-actionable row regardless of which guard set them, so
 * any downstream consumer that doesn't filter quality_flag still sees PASS/skip
 * rather than a phantom BUY (the tool_picks feed reads engine output directly).
 * Applied per-row just before push.
 *
 * ⛔ EXPORTED BECAUSE THE SOAK MUST NOT KEEP ITS OWN COPY. scripts/soak-commodities.js
 * classifies every flag it sees, and anything it does not recognise gets
 * ceiling 0 — any sighting fails. That is how a WORKING guard became a soak
 * failure twice: `edge_implausible` (added after the soak was written) and
 * `near_expiry` (2026-09-09, 450 bitcoin rows). The soak had failed 84 of 85
 * scheduled runs, which is how 84 red runs stopped meaning anything.
 *
 * A new flag added here now reaches the soak automatically, and
 * `tests/soak-flag-vocabulary.test.js` fails if one is ever added here without
 * a soak classification.
 */
// Why a row is PASS — ONE binding cause per row, stamped as `pass_reason` on
// commodity_edge_signals + commodity_edge_intraday (null on a BUY). Before this,
// "why is gold silent" was answered by inference: the intraday table carried no
// rationale (handoffs/EDGE_ALERTS_DARK_FEEDS_AND_MCP_SWEEP_2026-10-22.md P0).
// Precedence, first match wins — a row failing several gates is attributed to
// the one that would still stop it if the others were lifted, last-applied first:
//   entry_floor        sub-40c BUY demoted to WATCH (applyEntryFloor)
//   implausible_ceiling quality_flag edge_implausible
//   hard_suppress      any other quality flag (no book, stale, thin book, TWAP,
//                      near expiry, smile divergence…) or no Kalshi depth
//   yes_longshot | yes_net_below_floor | no_net_below_floor | no_side_disabled
//                      the post-spread side gate
//   edge_under_5pp     |gross edge| under MIN_EDGE_PP, or no edge computed
//   fused_no_edge      cleared every gate, then a tier cap / FRED demotion /
//                      engine rule / smile demotion collapsed it to NO_EDGE
export const PASS_REASONS = [
  'edge_under_5pp', 'yes_net_below_floor', 'no_net_below_floor', 'no_side_disabled',
  'yes_longshot', 'entry_floor', 'implausible_ceiling', 'hard_suppress', 'fused_no_edge',
];

export function passReasonFor({ direction, qualityFlag, entryFloor, gateReason, edge, noMarket }) {
  if (direction === 'BUY YES' || direction === 'BUY NO') return null;
  if (entryFloor) return 'entry_floor';
  if (qualityFlag === 'edge_implausible') return 'implausible_ceiling';
  if (qualityFlag != null || noMarket) return 'hard_suppress';
  if (gateReason) return gateReason;
  if (edge == null || Math.abs(edge) < MIN_EDGE_PP) return 'edge_under_5pp';
  return 'fused_no_edge';
}

// Side-gate refusals a `promote` rule with lift_side_gate may lift (EDGE_LOOP_V2 U5, S8). Quality
// flags, the implausible ceiling and the 40c entry floor are NOT in this set — a rule cannot lift
// a data fault, and the floor is Benny's 2026-10-02 reset, DB-enforced on the mint as well.
export const SOFT_SIDE_GATE_REASONS = new Set(['yes_net_below_floor', 'no_net_below_floor', 'yes_longshot', 'no_side_disabled']);

/**
 * One rule-lifted BUY per event per snapshot — the best gross |edge| strike keeps the side the lift
 * gave it; every other lifted strike is restored to the state the side gate left it in (its own
 * pass_reason, never a new one — the pass_reason vocabulary is a DB CHECK). The mint's day key then
 * makes it one pick per event per ET day. Pure; exported for the test.
 *   lifted: Map<strikeKey, { prior: { direction, confidence, fused_confidence, pass_reason, rationale } }>
 */
export function selectBestLiftedStrike(rows, lifted) {
  if (!lifted || lifted.size === 0) return rows;
  const live = rows.filter((r) => lifted.has(String(r.strike)) && (r.direction === 'BUY YES' || r.direction === 'BUY NO'));
  if (live.length <= 1) return rows;
  const best = live.reduce((a, b) => (Math.abs(b.fused_edge_pp ?? 0) > Math.abs(a.fused_edge_pp ?? 0) ? b : a));
  for (const r of live) {
    if (r === best) continue;
    const prior = lifted.get(String(r.strike))?.prior;
    if (!prior) continue;
    r.direction = prior.direction;
    r.confidence = prior.confidence;
    r.fused_confidence = prior.fused_confidence;
    r.pass_reason = prior.pass_reason;
    r.rationale = `${prior.rationale ?? ''} (rule lift yielded to the best strike ${best.strike})`.trim();
  }
  return rows;
}

export const HARD_SUPPRESS_FLAGS = new Set([
  'kalshi_no_book',
  'kalshi_stale',
  'edge_implausible',
  'kalshi_stale_divergence',
  'kalshi_thin_book_large_edge',
  'twap_settle_window',
  'near_expiry',
]);

// Kalshi-side suppression thresholds (2026-05-21 unified bitcoin-edge fix).
// Stale-print divergence: when classifyKalshiView returns 'stale_print' AND
// the live options-implied prob disagrees with the Kalshi side by more than
// this much, suppress the row. The 8c-vs-60c artifact lived in stale-print
// rows whose bid/ask happened to bracket an ancient lastPrice from a prior
// spot regime.
const STALE_PRINT_DIVERGENCE_CEILING = 0.25; // 25pp
// Thin-book large-edge ceiling: when passesLiquidityGate fails (volume_24h
// floor or quote-age) AND |edge| > this, suppress. Below the ceiling the row
// still ships as LOW with the gate-failed caveat in the rationale.
const THIN_BOOK_EDGE_CEILING = 0.10; // 10pp

// Snapshot-write guards. Hardening added after the 2026-05-15 Databento cutover
// surfaced a cold-start IV-solver bail-out (handoff: SILVER_EDGE_GUARDS_2026-05-15).
// Provider-agnostic — a no-op on Massive (server-side IV passes magnitude +
// smile-coherence trivially), real safety net on Databento or any future
// provider that re-engages the Brent solver in src/engine/options.js.
const MIN_STRIKES_PER_SNAPSHOT = 5;
const IV_HARD_CAP = 3.0;
const SMILE_CLUSTER_IV_FLOOR = 3.5;
const SMILE_CLUSTER_EPS = 0.02;
const SMILE_CLUSTER_LEN = 3;
// ⛔ TWO SILENCES (ENGINE_OUTAGE_ALARMS_AND_OPEN_FIXES_2026-11-03 P0-B). A null
// snapshot because an INPUT never arrived (no options chain, no spot, no
// underlying price) is an outage; a quiet board where no strike cleared the bar
// is the product working and still returns a snapshot. computeSnapshot records
// the missing input here so src/index.js can alarm on it — the guard-rejection
// exit below alarms on its own and leaves this unset. Nov 1–3 2026: the
// Databento sidecar died and this exit ran silently for 49 hours.
const lastInputSkip = new Map(); // commodity → { reason, detail }
export function getLastInputSkip(commodity) {
  return lastInputSkip.get(commodity) ?? null;
}
const firstSnapshotWritten = new Map(); // commodity → true once one clean parity write has landed this session
let prevMarketOpen = null; // tracks options-market-open transition for session reset

function maybeResetSessionFlags(now = new Date()) {
  const open = isOptionsMarketOpen(now);
  if (prevMarketOpen === false && open === true) {
    firstSnapshotWritten.clear();
  }
  prevMarketOpen = open;
}

// Spearman rank correlation between two numeric arrays of equal length.
// Used by the event-level smile-vs-Kalshi sanity pass. Returns null on
// degenerate inputs (length < 2 or zero variance after ranking).
function spearmanCorr(xs, ys) {
  const n = xs.length;
  if (n !== ys.length || n < 2) return null;
  const rank = (arr) => {
    const indexed = arr.map((v, i) => ({ v, i }));
    indexed.sort((a, b) => a.v - b.v);
    const r = new Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && indexed[j + 1].v === indexed[i].v) j++;
      const avg = (i + j + 2) / 2; // 1-based average rank for ties
      for (let k = i; k <= j; k++) r[indexed[k].i] = avg;
      i = j + 1;
    }
    return r;
  };
  const xr = rank(xs);
  const yr = rank(ys);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mx = mean(xr);
  const my = mean(yr);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let k = 0; k < n; k++) {
    const a = xr[k] - mx;
    const b = yr[k] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

function smileCoherenceCheck(rows) {
  const high = rows
    .filter((r) => r.options_iv != null && r.options_iv >= SMILE_CLUSTER_IV_FLOOR)
    .map((r) => r.options_iv);
  if (high.length < SMILE_CLUSTER_LEN) return { ok: true };
  high.sort((a, b) => a - b);
  let cluster = 1;
  for (let i = 1; i < high.length; i++) {
    if (Math.abs(high[i] - high[i - 1]) <= SMILE_CLUSTER_EPS) cluster++;
    else cluster = 1;
    if (cluster >= SMILE_CLUSTER_LEN) {
      return {
        ok: false,
        reason: 'smile_cluster',
        detail: { ivs: high.slice(i - SMILE_CLUSTER_LEN + 1, i + 1) },
      };
    }
  }
  return { ok: true };
}

// Order of operations:
//   1. Per-row drop: options_iv > IV_HARD_CAP (one bad strike shouldn't kill
//      the snapshot; smile interpolation already excludes IV > 1.5 contributors
//      but downstream `atmIv` can leak a ceiling-pegged value through).
//   2. Guard A — min strikes: filtered rows.length >= MIN_STRIKES_PER_SNAPSHOT.
//   3. Guard B — cold-start spot freshness: if firstSnapshotWritten[commodity]
//      is not set AND spot_source = 'prev_close_bridge', reject. Lets mid-session
//      thin-book gaps fall back to prev-close without bailing the engine, but
//      a fresh session must prove parity before any data lands.
//   4. Guard C — smile coherence: ≥3 strikes with IV ≥ 3.5 within 0.02 of each
//      other clusters at the solver ceiling. Real vol smiles don't cluster.
function validateSnapshot(rows, { commodity, spotSource }) {
  if (rows.length < MIN_STRIKES_PER_SNAPSHOT) {
    return { ok: false, reason: 'min_strikes', detail: { count: rows.length } };
  }
  if (!firstSnapshotWritten.get(commodity) && spotSource === 'prev_close_bridge') {
    return { ok: false, reason: 'cold_start_prev_close', detail: { spotSource } };
  }
  return smileCoherenceCheck(rows);
}

// ---------- Kalshi probability inference ----------
// Direct port of KalshiMarket.yes_implied_prob in commodity_edge/src/kalshi.py.

function kalshiYesImpliedProb(market) {
  const { yesBid, yesAsk, lastPrice, volume24h } = market;
  const hasBook = (yesBid ?? 0) > 0 && (yesAsk ?? 0) > 0;
  if (hasBook) {
    const spread = yesAsk - yesBid;
    const mid = (yesBid + yesAsk) / 2;
    if (spread <= 0.1) return mid;
    if (
      (volume24h ?? 0) >= MIN_VOL_FOR_LIVE_PRICE &&
      lastPrice != null &&
      lastPrice > 0 &&
      lastPrice < 1 &&
      yesBid - 0.05 <= lastPrice &&
      lastPrice <= yesAsk + 0.05
    ) {
      return lastPrice;
    }
    return mid;
  }
  // No live two-sided book — only trust lastPrice when there's recent volume.
  // Without a quote ts we can't verify recency directly; volume_24h is the
  // proxy — a strike with ≥ MIN_VOL_FOR_LIVE_PRICE in the last 24h has at
  // least one recent trade, which is much better than a single ancient print
  // on a $0 book. Returning null signals the caller ('cannot price this
  // strike'); caller writes a quality_flag row instead of a phantom edge.
  if (
    lastPrice != null &&
    lastPrice > 0 &&
    lastPrice < 1 &&
    (volume24h ?? 0) >= MIN_VOL_FOR_LIVE_PRICE
  ) {
    return lastPrice;
  }
  return null;
}

// V2 Phase 2 liquidity gate. Returns { ok, reason } — `ok=true` means the
// market is liquid enough that an actionable confidence is trustworthy.
// Failures are recorded so the rationale can name the specific gate that
// tripped. market.quoteTsMs is the fetch time of the book being priced
// (computeSnapshot sets it from kalshiQuotedAtMs); null passes, because the
// 90-second kalshi_stale guard is the one that owns an old book. nowMs is the
// snapshot's own clock.
function passesLiquidityGate(market, nowMs = Date.now()) {
  if (!market) return { ok: false, reason: 'no_market' };
  const vol = market.volume24h ?? 0;
  if (vol < MIN_VOL_FOR_LIVE_PRICE) {
    return { ok: false, reason: `volume_24h ${Math.round(vol)} < ${MIN_VOL_FOR_LIVE_PRICE}` };
  }
  const bid = market.yesBid ?? 0;
  const ask = market.yesAsk ?? 0;
  if (bid > 0 && ask > 0) {
    const spread = ask - bid;
    // 1e-9 epsilon absorbs float-rounding noise at the boundary (Kalshi quotes
    // are $0.01 granular, so "spread > 0.15" semantically means $0.16+).
    if (spread > MAX_BID_ASK_SPREAD + 1e-9) {
      return {
        ok: false,
        reason: `bid-ask spread $${spread.toFixed(2)} > $${MAX_BID_ASK_SPREAD.toFixed(2)}`,
      };
    }
  }
  // Null = fetch time unknown → fail open. Older than 30 min → demote.
  const quoteTsMs = market.quoteTsMs;
  if (quoteTsMs != null) {
    const ageSec = Math.max(0, Math.round((nowMs - quoteTsMs) / 1000));
    if (ageSec > MAX_QUOTE_AGE_SEC) {
      return { ok: false, reason: `quote ${ageSec}s stale (> ${MAX_QUOTE_AGE_SEC}s)` };
    }
  }
  return { ok: true, reason: null };
}

function classifyKalshiView(market) {
  const { yesBid, yesAsk, volume24h, lastPrice } = market;
  const hasBook = (yesBid ?? 0) > 0 && (yesAsk ?? 0) > 0;
  const spread = hasBook ? yesAsk - yesBid : 1.0;
  const wideSpread = spread > 0.2;
  if (hasBook && spread <= 0.1) return 'tight_book';
  if ((volume24h ?? 0) >= MIN_VOL_FOR_LIVE_PRICE && lastPrice > 0 && !wideSpread) return 'live';
  if (lastPrice > 0 && wideSpread) return 'wide_spread';
  if (lastPrice > 0) return 'stale_print';
  return 'no_market';
}

// ---------- IV smile from Massive chain ----------

function buildIvSmile(contracts, etfSpot) {
  const lo = etfSpot * 0.75;
  const hi = etfSpot * 1.25;
  // Each entry is [strike, iv, speculative] so ivAt can flag interpolations
  // that lean on thin-volume contracts (handoff §2.3). The row's confidence is
  // capped to 'low' downstream when smile contributors are speculative.
  //
  // Liquidity hard-floor (2026-05-21): the upstream passesQualityFilters in
  // feeds/massive.js + feeds/databento.js uses null-passthrough for cold-start
  // protection on off-hours snapshots. For bitcoin (OPRA-hours-only + paused
  // off-hours) we should never be in cold-start during writes — and on May 21
  // a single thin contract entering the smile as spot drifted made ATM IV
  // jump 33→66% on a $34 BTC move. Hard-reject contracts whose volume/OI
  // can't be confirmed above the floor, falling back to unfiltered only if
  // the filter would zero out the chain entirely.
  const filterLiquid = (c) =>
    c.iv != null &&
    c.strike != null &&
    c.iv >= 0.1 &&
    c.iv <= 1.5 &&
    (c.volume24h ?? 0) >= OPTION_QUALITY_MIN_VOLUME &&
    (c.openInterest ?? 0) >= OPTION_QUALITY_MIN_OI;
  const filterLoose = (c) =>
    c.iv != null && c.strike != null && c.iv >= 0.1 && c.iv <= 1.5;
  const liquidContracts = contracts.filter(filterLiquid);
  const atmPool = liquidContracts.length > 0 ? liquidContracts : contracts.filter(filterLoose);

  const clean = [];
  for (const c of atmPool) {
    if (c.strike < lo || c.strike > hi) continue;
    if (c.strike >= etfSpot && c.contractType === 'call') clean.push([c.strike, c.iv, !!c.speculative]);
    else if (c.strike < etfSpot && c.contractType === 'put') clean.push([c.strike, c.iv, !!c.speculative]);
  }
  clean.sort((a, b) => a[0] - b[0]);

  // ATM IV: average put + call at the closest strike where both legs exist,
  // filtered for liquidity. Put-call parity says the two should match; if
  // they disagree by >10% absolute, flag speculative (something is off on
  // one leg). Falls back to single-leg + speculative when no paired strike
  // exists at all. Was previously single closest contract with no liquidity
  // floor — meaning a thin strike could become ATM IV whenever spot crossed
  // a boundary, causing the May 21 13-min 33→66→39% IV swing.
  let atmIv = null;
  let atmSpeculative = false;
  if (atmPool.length > 0) {
    const byStrike = new Map(); // strike → { call, put }
    for (const c of atmPool) {
      const existing = byStrike.get(c.strike) || {};
      if (c.contractType === 'call') existing.call = c;
      else if (c.contractType === 'put') existing.put = c;
      byStrike.set(c.strike, existing);
    }
    let bestPaired = null;
    let bestPairedDist = Infinity;
    let bestSingle = null;
    let bestSingleDist = Infinity;
    for (const [strike, legs] of byStrike) {
      const d = Math.abs(strike - etfSpot);
      if (legs.call && legs.put && d < bestPairedDist) {
        bestPairedDist = d;
        bestPaired = legs;
      }
      if ((legs.call || legs.put) && d < bestSingleDist) {
        bestSingleDist = d;
        bestSingle = legs.call || legs.put;
      }
    }
    if (bestPaired) {
      const ivCall = bestPaired.call.iv;
      const ivPut = bestPaired.put.iv;
      atmIv = (ivCall + ivPut) / 2;
      atmSpeculative =
        !!bestPaired.call.speculative ||
        !!bestPaired.put.speculative ||
        Math.abs(ivCall - ivPut) > 0.10;
    } else if (bestSingle) {
      atmIv = bestSingle.iv;
      atmSpeculative = true; // single-leg ATM is always speculative
    }
  }

  // ivAt returns { iv, speculative } — speculative=true when any of the
  // contracts feeding the interpolation (or extrapolation) was thin-volume.
  function ivAt(targetStrikeEtf) {
    if (clean.length === 0) return { iv: atmIv, speculative: atmSpeculative };
    if (targetStrikeEtf <= clean[0][0]) return { iv: clean[0][1], speculative: clean[0][2] };
    if (targetStrikeEtf >= clean[clean.length - 1][0]) {
      const last = clean[clean.length - 1];
      return { iv: last[1], speculative: last[2] };
    }
    for (let i = 1; i < clean.length; i++) {
      if (clean[i][0] >= targetStrikeEtf) {
        const [x0, y0, s0] = clean[i - 1];
        const [x1, y1, s1] = clean[i];
        const t = (targetStrikeEtf - x0) / (x1 - x0);
        return { iv: y0 + (y1 - y0) * t, speculative: s0 || s1 };
      }
    }
    return { iv: atmIv, speculative: atmSpeculative };
  }

  return { atmIv, ivAt };
}

// ---------- public API ----------

export async function discoverEvent(config) {
  // config.eventFilter optionally restricts candidate events before picking the
  // soonest. Used by bitcoin to skip hourly KXBTCD settles outside the IBIT
  // chain window; silver/gold/oil don't set a filter and pass through.
  const ev = await getNextEvent(config.seriesTicker, { filter: config.eventFilter });
  if (!ev) return null;
  return fetchEvent(ev.event_ticker);
}

// Kalshi trading fee for ONE contract, as a probability FRACTION (EDGE_MARKETS
// §1.4, 2026-08-31).
//
// ⛔ SOURCE OF TRUTH IS THE SITE: prediction-marketspicks/lib/tools/kalshi-fees.ts
// (`feeCents`). It is replicated rather than imported because this engine is a
// separate repo and cannot reach across; if the published schedule changes,
// change it THERE and mirror here in the same commit.
//
//   fee = ceil(0.07 · p · (1−p) · 100) cents, per contract, taker.
//
// Two properties that matter for how it is used below:
//   · it is SYMMETRIC in p — fee(p) === fee(1−p) — so the NO contract at
//     (1 − yesBid) is charged exactly fee(yesBid). No separate NO branch.
//   · it PEAKS at p=0.5 (1.75¢) and vanishes at the wings, so it bites hardest
//     precisely in the mid-band that produces this tool's realised profit. A
//     5pp gross edge at 50¢ is ~3.2pp after fee alone — which is why a tier
//     computed on gross was never a statement about money.
export function feeFraction(priceFraction) {
  if (!Number.isFinite(priceFraction)) return 0;
  const p = Math.min(1, Math.max(0, priceFraction));
  return Math.ceil(0.07 * p * (1 - p) * 100) / 100;
}

// Post-spread, side-aware BUY gate (bitcoin only — BITCOIN_EDGE_NO_SIDE_FIX_2026-06-16).
//
// The legacy gate compared |edge| to a single symmetric threshold and set the
// side from the sign alone, so it flipped to BUY NO on every negative-edge strike
// with no check that the NO contract clears a real edge after its own ask-side
// spread. This charges each side its actual ask-side spread off the live Kalshi
// book and holds the NO side to a stricter floor:
//   - YES net edge = chosenProb - yesAsk   (the price to lift the YES offer)
//   - NO  net edge = yesBid   - chosenProb   (NO ask = 1 - yesBid, so this is the
//                                             post-spread NO edge, derived purely
//                                             from the published bid)
// YES is preferred when both sides somehow qualify (the profitable cluster). The
// returned netEdge drives confidence/tier magnitude so spread cost is reflected
// in the tier. pass=false => not a BUY (caller emits PASS/low). Pure + deterministic.
export function postSpreadSideGate({
  chosenProb,
  yesBid,
  yesAsk,
  minEdgeYes,
  minEdgeNo,
  noSideEnabled = true,
  chargeFees = false,
}) {
  // NET OF FEES TOO (§1.4). The spread was already charged here — this adds the
  // other real cost, so `netEdge` is what the position actually clears and the
  // floors below are floors on MONEY, not on a gross gap. Opt-in per commodity
  // via config.chargeFees so enabling it is a deliberate, recorded signal change
  // (it moves published tiers) rather than a silent one.
  //
  // Charged on the side actually lifted: YES at the ask, NO at (1 − yesBid).
  // feeFraction is symmetric, so the NO fee is feeFraction(yesBid).
  const yesFee = chargeFees && yesAsk != null ? feeFraction(yesAsk) : 0;
  const noFee = chargeFees && yesBid != null ? feeFraction(yesBid) : 0;
  const yesNet = chosenProb != null && yesAsk != null ? chosenProb - yesAsk - yesFee : null;
  const noNet = chosenProb != null && yesBid != null ? yesBid - chosenProb - noFee : null;
  if (yesNet != null && yesNet >= minEdgeYes) {
    return { pass: true, dirYes: true, netEdge: yesNet, yesNet, noNet, reason: null };
  }
  // Evaluate the NO floor BEFORE consulting the kill switch, so `reason` can tell
  // the caller WHICH of the two stopped this row. ANDing them (the pre-2026-08-13
  // form) collapsed both into pass=false, and the rationale builder guessed
  // "below the floor" — printing that on rows clearing it by 6.9pp. A suppressed
  // side and a failed floor are different facts and must not share one message.
  if (noNet != null && noNet >= minEdgeNo) {
    if (noSideEnabled) {
      return { pass: true, dirYes: false, netEdge: noNet, yesNet, noNet, reason: null };
    }
    return { pass: false, dirYes: null, netEdge: null, yesNet, noNet, reason: 'no_side_disabled' };
  }
  return { pass: false, dirYes: null, netEdge: null, yesNet, noNet, reason: 'below_floor' };
}

// YES favorite/longshot recalibration (TOOL_RECALIBRATION_ROUND2_2026-07-21) — pure.
// Given the live yesAsk, returns the effective YES post-spread floor and whether
// the YES side is a suppressed longshot:
//   - favorites (yesAsk >= favPrice) must clear favFloor (10pp) — the 85-92c
//     model-saturation artifact (model 89.8% vs realized 75.7%, n=37);
//   - mid-band keeps midFloor (5pp) — the tool's entire realized profit;
//   - longshots (yesAsk < longshotMin, i.e. <15c) are flagged for suppression.
// enabled=false reverts to symmetric: midFloor everywhere, never a longshot.
// Longshot suppression itself is applied at the call site (only when a YES BUY
// would otherwise fire); this helper only classifies the price.
export function resolveYesFloor({ yesAsk, enabled = true, favPrice, favFloor, midFloor, longshotMin }) {
  if (!enabled) return { minEdgeYes: midFloor, longshot: false };
  const minEdgeYes = yesAsk != null && yesAsk >= favPrice ? favFloor : midFloor;
  const longshot = yesAsk != null && yesAsk < longshotMin;
  return { minEdgeYes, longshot };
}

// Physical-measure mu for the TWAP path (BITCOIN_V2_CUTOVER_2026-07-27) — pure.
// shStats.mu_annual arrives pre-clamped to +/-3.0/yr (MU_CAP in
// short-horizon-vol.js) — a 60d-drift sanity band, ~30x too tight for
// intra-hour momentum. Consume the RAW buffer drift instead, shrunk by
// lambda (scale) and clamped to a horizon-appropriate +/-capAnnual. Falls
// back to the clamped mu when the raw field is absent (old buffer shape) so
// a partial deploy can't produce an undefined mu; degrades to 0 (= pure
// vol model) when neither resolved.
export function resolveTwapMu({ muRaw, muClamped = null, scale = BTC_MU_SCALE, capAnnual = BTC_MU_CAP_ANNUAL }) {
  const base = Number.isFinite(muRaw) ? muRaw : Number.isFinite(muClamped) ? muClamped : 0;
  const scaled = base * scale;
  return Math.max(-capAnnual, Math.min(capAnnual, scaled));
}

// The reader-facing sentence on a BUY row. One builder, because repriceBuyRow has to swap it
// for the same sentence at a new price.
function buySentence(config, { strike, prob, kalshiProb, dirYes }) {
  return (
    `Model implies ${(prob * 100).toFixed(0)}% chance ${config.commodity} above $${Number(strike).toFixed(2)}, ` +
    `market prices it at ${(kalshiProb * 100).toFixed(0)}%. ` +
    `${dirYes ? 'YES' : 'NO'} is underpriced by ${Math.abs((prob - kalshiProb) * 100).toFixed(1)}pp.`
  );
}

// Returns { meta, rows } shaped for the supabase writer. Returns null if any
// upstream feed has no data yet (cold-start race) or a fail-open guard fires.
// `afterHours` (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09 B1): bitcoin's price-action read outside
// US options hours. No chain, no ETF ratio, no smile, no IV; σ = α·(15-min realized) + (1−α)·(20-day realized). Every
// branch it adds is guarded by `afterHours`, so with it false this function is byte-for-byte the daytime engine.
export async function computeSnapshot(config, event, { now = new Date(), afterHours = false } = {}) {
  // Cleared on every call; set only on the "an input never arrived" exits below.
  lastInputSkip.delete(config.commodity);
  // Spot source ladder (oil-specific path is the most complex):
  //   silver/gold        → Pyth via getPrice(config.pythSymbol)
  //   bitcoin            → BRTI constituent basket (getBrtiSpot) — Kalshi
  //                        settles KXBTCD on CF Benchmarks BRTI, so the basket
  //                        that BRTI is computed from beats Pyth's own aggregate
  //   oil PRIMARY        → USO-synthetic (Databento USO mid × FRED anchor)
  //   oil SECONDARY      → contract-aware Yahoo (CLM26.NYM etc.)
  //   oil TERTIARY       → Yahoo CL=F continuous (getOilSpot)
  // USO-synthetic landed 2026-05-22 as Phase B of the V2 cutover plan;
  // Yahoo paths are preserved as fallbacks so any synthetic failure mode
  // is covered without a deploy. See src/feeds/uso-synthetic.js.
  const useUsoSynthetic = config.useUsoSynthetic === true;
  const useYahooSpot = config.useYahooSpot === true;
  const useBrtiSpot = config.useBrtiSpot === true;
  const usePythWtiSpot = config.usePythWtiSpot === true;

  // Chain must be fetched before spot when useUsoSynthetic is on — the
  // synthetic needs the live USO mid that already rides on every chain
  // contract as underlyingPrice. For Pyth/Yahoo paths the order doesn't
  // matter, so we always fetch chain first to keep one code path.
  const chain = afterHours ? null : getChain(config.underlyingEtf);

  let spot = null;
  // Bitcoin only: the ref/pub pair from getBtcSpot(). Null on every other
  // commodity and whenever the CF feed is disarmed, in which case `.ref` and
  // `.pub` are both the basket and nothing downstream changes.
  let btcSpot = null;

  // PRIMARY (oil only): USO-synthetic. Derives WTI spot from live USO mid
  // off the chain × daily wti/uso ratio anchored to FRED DCOILWTICO.
  if (useUsoSynthetic && chain?.contracts?.length > 0) {
    const usoLive = chain.contracts.find((c) => c.underlyingPrice != null)?.underlyingPrice;
    if (usoLive > 0) {
      try {
        const synthetic = await synthesizeWtiSpot(usoLive);
        if (synthetic) {
          spot = synthetic;
          console.log(
            `[${config.commodity}] USO-synthetic spot: USO $${usoLive.toFixed(2)} × ${synthetic.anchor.wti_per_uso.toFixed(4)} = $${synthetic.price.toFixed(2)} WTI (anchor ${synthetic.anchor.as_of})`,
          );
        } else {
          console.warn(
            `[${config.commodity}] USO-synthetic returned null (anchor unavailable) — falling back to contract-aware Yahoo`,
          );
        }
      } catch (err) {
        console.warn(
          `[${config.commodity}] USO-synthetic threw: ${err?.message || err} — falling back to contract-aware Yahoo`,
        );
      }
    } else {
      console.warn(
        `[${config.commodity}] no underlyingPrice on chain contracts — falling back to contract-aware Yahoo`,
      );
    }
  }

  // PRIMARY (oil, 2026-08-27): Pyth front-month WTI future off Pythnet.
  //
  // Freshness is checked HERE rather than trusted, because getPrice() returns the
  // last cached tick whether or not upstream is still alive — the exact shape that
  // let gold and silver sit frozen for 28 hours while looking fine
  // (docs/lessons/freshness-is-a-property-of-the-timestamp.md in the site repo).
  // Stale => fall through to the Yahoo rungs rather than publish a dead number.
  if (!spot && usePythWtiSpot) {
    const px = getPrice(WTI_FRONT_MONTH_SYMBOL);
    const ageMs = px ? Date.now() - px.publishTimeMs : Infinity;
    if (px && ageMs <= PYTH_WTI_MAX_AGE_MS) {
      spot = px;
      console.log(
        `[${config.commodity}] PRIMARY spot ${px.source} = $${px.price.toFixed(2)} (${Math.round(ageMs / 1000)}s old)`,
      );
    } else if (px) {
      console.warn(
        `[${config.commodity}] Pyth WTI is ${Math.round(ageMs / 60000)}min stale — falling back to Yahoo`,
      );
    }
  }

  // SECONDARY (oil only): contract-aware Yahoo (Part B of
  // OIL_EDGE_WTI_ROLLOVER_FIX_2026-05-13). Resolve the active settle
  // contract from Kalshi /series and pull the matching specific-month
  // Yahoo ticker (CLM26.NYM, CLN26.NYM, ...).
  if (!spot && useYahooSpot && config.useContractAwareSpot === true) {
    try {
      const settle = await getActiveSettleContract(config.seriesTicker, event.closeTime, event.rulesPrimary);
      if (settle) {
        const cSpot = await getContractSpot(settle.yyyymm);
        if (cSpot && cSpot.price > 0) {
          spot = {
            price: cSpot.price,
            publishTimeMs: cSpot.publishTimeMs,
            source: cSpot.source, // e.g. 'yahoo_clm26_nym'
          };
          continuousSince.delete(config.commodity);
          continuousAlerted.delete(config.commodity);
          console.log(
            `[${config.commodity}] contract-aware spot ${settle.contract} (${cSpot.symbol}) = $${cSpot.price.toFixed(2)}`,
          );
        } else {
          console.warn(
            `[${config.commodity}] contract-aware spot lookup empty for ${settle.contract} — falling back to CL=F`,
          );
        }
      } else {
        console.warn(
          `[${config.commodity}] could not resolve settle contract for ${config.seriesTicker} — falling back to CL=F`,
        );
      }
    } catch (err) {
      console.warn(
        `[${config.commodity}] contract-aware spot resolution failed: ${err?.message || err} — falling back to CL=F`,
      );
    }
  }

  // TERTIARY: silver/gold = Pyth; bitcoin = CF Benchmarks BRTI (basket fallback); oil = Yahoo CL=F.
  if (!spot) {
    if (useYahooSpot) {
      spot = getOilSpot();
    } else if (useBrtiSpot) {
      // ⛔ TWO NUMBERS FROM HERE ON. `btcSpot.ref` prices the model; `btcSpot.pub`
      // is the only one that may be written to a row or a payload. `spot` is bound
      // to ref so every probability/edge computation below is on the settlement
      // index unchanged; the row writer reaches for `publicSpot` explicitly.
      btcSpot = getBtcSpot();
      spot = btcSpot ? btcSpot.ref : null;
    } else {
      spot = getPrice(config.pythSymbol);
    }
    if (spot && useYahooSpot) {
      console.log(`[${config.commodity}] TERTIARY spot ${spot.source} = $${spot.price.toFixed(2)}`);
      noteContinuousFallback(config.commodity, spot.source);
    }
  }

  // Delta-bridge (oil, config.bridgeSpotWithProxy — see bridgeOilSpot). Applies to
  // whichever Yahoo rung answered. Falls back to the raw print, which the
  // maxSpotAgeMs gate below then demotes (a 10–20 min old quote vs a 120 s bar).
  if (spot && useYahooSpot && config.bridgeSpotWithProxy === true) {
    const nowMs = Date.now();
    const proxyNow = getPrice(WTI_PROXY_SYMBOL);
    const proxyAtAnchor = Number.isFinite(spot.publishTimeMs)
      ? wtiProxyRawAt(spot.publishTimeMs, OIL_BRIDGE_ANCHOR_GAP_MS)
      : null;
    const bridged = bridgeOilSpot(spot, { proxyNow, proxyAtAnchor, nowMs });
    if (bridged) {
      console.log(
        `[${config.commodity}] spot bridged ${spot.source} $${spot.price.toFixed(2)} (${bridged.bridge.anchorAgeS}s old) ` +
          `${bridged.bridge.delta >= 0 ? '+' : ''}${bridged.bridge.delta.toFixed(2)} → $${bridged.price.toFixed(2)}`,
      );
      spot = bridged;
    } else {
      const why = !proxyNow
        ? 'proxy not polled'
        : !Number.isFinite(proxyNow.publishTimeMs) || nowMs - proxyNow.publishTimeMs > OIL_BRIDGE_FROZEN_MS
          ? `proxy frozen ${Math.round((nowMs - (proxyNow.publishTimeMs ?? nowMs)) / 1000)}s`
          : proxyAtAnchor == null
            ? 'no proxy sample at the print time'
            : 'move outside the bridge cap';
      console.warn(`[${config.commodity}] spot NOT bridged (${why}) — raw ${spot.source} print, stale-spot gate applies`);
    }
  }

  if (!spot) {
    console.warn(
      `[${config.commodity}] no spot price (${
        useYahooSpot ? 'yahoo CL=F' : useBrtiSpot ? 'BRTI basket' : `pyth ${config.pythSymbol}`
      }) — skipping snapshot`,
    );
    lastInputSkip.set(config.commodity, {
      reason: 'no_spot_price',
      detail: { source: useYahooSpot ? 'yahoo CL=F' : useBrtiSpot ? 'BRTI basket' : `pyth ${config.pythSymbol}` },
    });
    return null;
  }
  if (!afterHours && (!chain || !chain.contracts || chain.contracts.length === 0)) {
    console.warn(
      `[${config.commodity}] empty chain — skipping snapshot (chain=${chain ? 'present' : 'null'}, contracts=${chain?.contracts?.length ?? 0})`,
    );
    lastInputSkip.set(config.commodity, {
      reason: 'no_options_chain',
      detail: { underlying: config.underlyingEtf, chain: chain ? 'present' : 'null', contracts: chain?.contracts?.length ?? 0 },
    });
    return null;
  }

  const spotPrice = spot.price;
  let etfPrice = afterHours
    ? null
    : chain.contracts.find((c) => c.underlyingPrice != null)?.underlyingPrice || null;
  if (!afterHours && !etfPrice) {
    try {
      etfPrice = await fetchPrevClose(config.underlyingEtf);
    } catch (err) {
      console.warn(`[${config.commodity}] ${config.underlyingEtf} spot fallback failed: ${err?.message || err}`);
      lastInputSkip.set(config.commodity, {
        reason: 'no_underlying_price',
        detail: { underlying: config.underlyingEtf, error: String(err?.message || err).slice(0, 200) },
      });
      return null;
    }
  }
  if (afterHours ? !(spotPrice > 0) : !etfPrice || etfPrice <= 0 || spotPrice <= 0) {
    console.warn(
      `[${config.commodity}] bad spot/etf — skipping snapshot (etfPrice=${etfPrice}, spotPrice=${spotPrice})`,
    );
    lastInputSkip.set(config.commodity, {
      reason: 'no_underlying_price',
      detail: { underlying: config.underlyingEtf, etfPrice, spotPrice },
    });
    return null;
  }

  const ratio = afterHours ? null : etfPrice / spotPrice;
  const closeMs = new Date(event.closeTime).getTime();
  const T = yearFraction(now.getTime() / 1000, closeMs / 1000);
  if (T <= 0) {
    console.warn(
      `[${config.commodity}] event already expired — skipping snapshot (closeTime=${event.closeTime}, T=${T})`,
    );
    return null;
  }

  const smile = afterHours ? null : buildIvSmile(chain.contracts, etfPrice);

  // Variance clock — SHADOW (METALS_EDGE_VARIANCE_CLOCK_2026-10-23 PART 2.3).
  // gold/silver only (config.varianceClock). T_clock prices a second probability,
  // prob_clock, written beside prob_physical; direction, edge, tier, alerts and
  // picks keep reading prob_physical exactly as before. No usable clock row
  // (none fitted, stale > 14 d, bad weights) ⇒ T_clock null ⇒ prob_clock null.
  const clockRow = config.varianceClock === true ? getVarianceClock(config.commodity) : null;
  const clockProfile = config.varianceClock === true
    ? resolveVarianceClock(clockRow, { nowMs: now.getTime(), commodity: config.commodity })
    : null;
  const Tclock = clockProfile ? effectiveYearFraction(now.getTime(), closeMs, clockProfile) : null;
  // LIVE clock (OIL_EDGE_DEEP_DIVE_2026-11-09 U2, oil): with config.clockGoverns and
  // an ACTIVE, fresh clock row, prob_physical itself is priced on T_clock —
  // direction, edge, tier, the mint and the alert all read the clock. A shadow
  // row (active=false) only ever writes prob_clock, so the Loop v2 promotion
  // semantics (active = owns the decision) hold here too. Fail-open: no usable
  // clock ⇒ calendar T, exactly the pre-clock engine.
  const clockGoverns = config.clockGoverns === true && clockRow?.active === true && Tclock != null && Tclock > 0;
  const Tphysical = clockGoverns ? Tclock : T;
  if (clockGoverns) {
    console.log(
      `[${config.commodity}] variance clock governs: T_clock ${(Tclock * 8760).toFixed(2)}h vs calendar ${(T * 8760).toFixed(2)}h (edge_calibration_maps #${clockRow.id})`,
    );
  }

  // V2 physical-measure inputs — drift + realized vol estimated once per
  // snapshot, then applied per-strike alongside the legacy risk-neutral path.
  // Both drift and vol estimators are cached internally; warmVolCache populates
  // the synchronous cache estimateVol() reads from when iterating strikes.
  // Failures fall back to mu=0 / vol=iv (i.e. v2 collapses to v1 behaviour
  // for that snapshot) — never throws.
  let driftEst = null;
  try {
    driftEst = await estimateDrift(config.commodity, { now });
  } catch (err) {
    console.warn(`[${config.commodity}] drift estimate failed: ${err?.message || err}`);
  }
  try {
    await warmVolCache(config.commodity, { now });
  } catch (err) {
    console.warn(`[${config.commodity}] vol cache warm failed: ${err?.message || err}`);
  }
  // After hours the 20-day realized vol REPLACES the options term of the σ blend; without it there is no honest σ.
  const rv20AfterHours = afterHours ? getRealizedVol20(config.commodity) : null;
  if (afterHours && rv20AfterHours == null) {
    console.warn(`[${config.commodity}] after hours: no 20-day realized vol — skipping snapshot`);
    lastInputSkip.set(config.commodity, { reason: 'no_realized_vol', detail: { session: 'after_hours' } });
    return null;
  }
  const muUsed = driftEst?.mu ?? null;
  const muSource = driftEst?.source ?? 'fallback_zero';
  const muConfidence = driftEst?.confidence ?? 'low';

  // Short-horizon σ + μ estimator (Pyth tick buffer). When config.use-
  // ShortHorizonRv is true, the per-strike vol blender below uses these
  // realized estimates instead of the σ × shortHorizonVolScale ramp. The
  // ramp stays wired as a cold-buffer fallback only — on the first ~5min
  // after a Fly redeploy or when the Pyth feed is stale, shStats is null
  // and rows go out with quality_flag='cold_buffer'.
  let shStats = null;
  let eventColdBuffer = false;
  if (config.useShortHorizonRv === true) {
    shStats = getShortHorizonStats(config.commodity, {
      lookbackMin: config.shortHorizonLookbackMin ?? 15,
      now,
    });
    if (shStats == null) eventColdBuffer = true;
  }
  // α(T) blend factor — full short-horizon RV at T → 0, full IV smile at
  // T ≥ shortHorizonVolCapHours. Linear ramp in between. Computed once
  // per snapshot since T is constant across the strikes of an event.
  const shortHorizonCapHours = config.shortHorizonVolCapHours ?? 1;
  const T_hours = T * 365 * 24;
  const alphaShortHorizon = shortHorizonCapHours > 0
    ? Math.max(0, Math.min(1, 1 - T_hours / shortHorizonCapHours))
    : 0;

  // FRED Phase 5 cross-check — once per snapshot. Compares realtime spot
  // (Pyth or Yahoo) against the FRED daily close. >150bp divergence flags
  // the realtime feed as likely stale; per-row tier/confidence get
  // demoted one notch downstream. Silver/copper opt out via fredSeriesId=null.
  let fredDivergenceBp = null;
  let divergenceWarning = false;
  let fredObservationDate = null;
  // Why the tier got demoted — FRED divergence or spot staleness. Kept separate
  // from the boolean so the caveat text can name the real cause.
  let spotWarningReason = null;
  if (config.fredSeriesId) {
    const fred = await getFredDailyClose(config.fredSeriesId);
    if (fred && fred.age_hours < FRED_MAX_AGE_HOURS && fred.price > 0) {
      fredDivergenceBp = ((spotPrice - fred.price) / fred.price) * 10000;
      fredObservationDate = fred.observation_date;
      if (Math.abs(fredDivergenceBp) > FRED_DIVERGENCE_BP_THRESHOLD) {
        divergenceWarning = true;
        spotWarningReason =
          `spot diverges from FRED ${config.fredSeriesId} by ` +
          `${Math.abs(fredDivergenceBp).toFixed(0)}bp`;
        console.warn(
          `[${config.commodity}] FRED divergence ${fredDivergenceBp.toFixed(0)}bp ` +
          `(spot ${spotPrice.toFixed(2)} vs FRED ${config.fredSeriesId} ` +
          `${fred.price.toFixed(2)} on ${fredObservationDate}) — demoting tier`,
        );
      }
    }
  }

  // Spot staleness gate (2026-08-19). Replaces what the FRED cross-check was
  // meant to do for gold and never did: GOLDPMGBD228NLBM was deleted from FRED
  // on 2022-01-31 (ICE Benchmark Administration licensing) but was wired up in
  // 2026-05, so every gold snapshot since called a dead series, took a 400, and
  // skipped the check while the config claimed a guard existed.
  //
  // Checking the feed's OWN publish timestamp is a better instrument than
  // cross-checking its price against a second vendor's daily close: divergence
  // is an indirect proxy for staleness, needs a second dependency, and can be
  // withdrawn from under us (which is exactly what happened). Pyth publishes
  // publish_time on every tick and pyth.js already carries it through as
  // publishTimeMs.
  //
  // Opt-in per commodity via config.maxSpotAgeMs — null means no gate, matching
  // how fredSeriesId opts out. Oil had none while its spot was the delayed Yahoo
  // print (a Pyth-scale threshold would have flagged it permanently); since the
  // delta-bridge (U1, 2026-11-09) its spot is as-of the proxy's last print, so a
  // 120 s bar now means "the bridge fell back to the raw delayed quote" and the
  // tier is demoted exactly as for a dead metals feed.
  const maxSpotAgeMs = config.maxSpotAgeMs ?? null;
  const spotAgeMs = spot.publishTimeMs ? Date.now() - spot.publishTimeMs : null;
  if (maxSpotAgeMs && spotAgeMs !== null && spotAgeMs > maxSpotAgeMs) {
    divergenceWarning = true;
    spotWarningReason =
      `${spot.source ?? 'spot'} last published ${(spotAgeMs / 1000).toFixed(0)}s ago ` +
      `(max ${(maxSpotAgeMs / 1000).toFixed(0)}s)`;
    console.warn(
      `[${config.commodity}] STALE SPOT — ${spotWarningReason} — demoting tier`,
    );
  }

  // --- Atomic Kalshi leg (2026-06-10 stale-Kalshi-leg fix) ---
  // event.markets was captured at discovery and the event-refresh timer only
  // re-pulls every 30 min — for hourly KXBTCD that book could be ~1h stale
  // while spot + the IBIT chain ran live every snapshot, surfacing any BTC move
  // since discovery as a phantom edge. Re-pull the whole book in one
  // with_nested_markets call here, in the same pass as spot, and stamp
  // kalshi_quoted_at.
  // ⛔ THIS BOOK IS THE PRICE. Never lay the websocket's cached quote over it:
  // until 2026-12-31 that overlay had no age check, so when the socket fell
  // behind, a fresh price was replaced by one minutes old while kalshi_quoted_at
  // kept the fresh time, and gold/silver/oil published edges nobody could get
  // (site handoff EDGE_STALE_KALSHI_PRICE_AND_WEEKLY_CHECK_2026-12-31 Q1).
  // On refetch failure we fall back to the discovery markets and let the
  // staleness guard below flag them via event.fetchedAtMs.
  let snapshotMarkets = event.markets;
  let kalshiQuotedAtMs = event.fetchedAtMs ?? null;
  try {
    const refreshed = await refetchEventMarkets(event.eventTicker);
    if (refreshed.markets.length > 0) {
      snapshotMarkets = refreshed.markets;
      kalshiQuotedAtMs = refreshed.fetchedAtMs;
    } else {
      console.warn(`[${config.commodity}] kalshi book refetch returned 0 markets — using discovery snapshot`);
    }
  } catch (err) {
    console.warn(
      `[${config.commodity}] kalshi book refetch failed: ${err?.message || err} — using discovery snapshot`,
    );
  }
  const kalshiQuotedAtIso = kalshiQuotedAtMs != null ? new Date(kalshiQuotedAtMs).toISOString() : null;
  const kalshiSkewSeconds =
    kalshiQuotedAtMs != null ? Math.max(0, Math.round((now.getTime() - kalshiQuotedAtMs) / 1000)) : null;

  // --- Bitcoin-only strike band (2026-06-10 BITCOIN_EDGE_STRIKE_BAND handoff) ---
  // Persist + evaluate only strikes within ±strikeBandPct of spot OR with a live
  // two-sided book (union). The hourly KXBTCD ladder spans the whole wing (~188
  // strikes), but hourly BTC σ ≈ 0.4–0.7% makes anything past ±6% unreachable
  // within the contract's life — 85% of those strikes carry zero volume, no
  // book, or a prob saturated at 0/1. Filtering here (not just on display) means
  // skipped strikes write no row at all — no dead-weight flag rows. Bitcoin-only
  // via config.strikeBandPct; silver/gold/oil leave it unset and keep the full
  // (already-narrow) ladder. The live-book arm still captures cascade-hour wing
  // strikes that traders are actively quoting beyond ±6%.
  //
  // ⛔ The live-book arm requires a TRADEABLE book, not any book. `yesBid > 0 &&
  // yesAsk > 0` is permanently true for every deep-ITM strike (they sit at
  // 0.99/1.00 forever), so the `||` used to readmit every strike the band had
  // just excluded — 90 of 94 rows on the 2026-08-13 19:59:45Z board, each
  // contributing an identical +0.5pp. See thresholds.js BTC_WING_* and
  // BITCOIN_EDGE_MU_CAP_SATURATION_2026-08-13 §7.3.
  if (config.strikeBandPct != null && spotPrice > 0) {
    const band = config.strikeBandPct;
    const before = snapshotMarkets.length;
    let wingKept = 0;
    snapshotMarkets = snapshotMarkets.filter((m) => {
      if (!keepStrike(m, spotPrice, band)) return false;
      if (Math.abs(m.floorStrike / spotPrice - 1) > band) wingKept += 1;
      return true;
    });
    console.log(
      `[${config.commodity}] strike band ±${(band * 100).toFixed(0)}% of $${spotPrice.toFixed(0)}: ${snapshotMarkets.length}/${before} strikes kept (${wingKept} beyond the band on a tradeable book)`,
    );
  }

  // Hoisted to module scope (2026-09-10) so the soak can IMPORT this vocabulary
  // instead of keeping a hand-maintained copy. See HARD_SUPPRESS_FLAGS below.

  // Seconds to close is constant across the strikes of an event, so compute it
  // once. Bitcoin-only via config.minSecondsToClose; the daily commodities have
  // no T → 0 problem at their cadence and leave it unset.
  const secondsToClose = Math.max(0, Math.round((closeMs - now.getTime()) / 1000));
  const nearExpiry =
    config.minSecondsToClose != null && secondsToClose < config.minSecondsToClose;
  if (nearExpiry) {
    console.log(
      `[${config.commodity}] ${secondsToClose}s to close (< ${config.minSecondsToClose}s) — rows flagged near_expiry and suppressed to PASS`,
    );
  }

  const rows = [];
  // NO-side evaluations the kill switch (config.noSideEnabled=false) stops, kept
  // for the off-record shadow ledger only (selectNoSideShadow, below). Never a
  // pick, never an alert, never copied: see config.noSideShadow in commodities.js.
  const noSideCandidates = [];
  // Loop v2: strike → { rules: [rule ids], hot_pot } for every row a rule touched; the
  // minted pick's regime_tags carries it (index.js postMintedPick). Not an upsert column.
  const ruleTags = {};
  // What the publish-time re-read needs per strike and the row does not carry (mint-guard.js
  // recheckMint): { ticker, implausibleCeiling, lifted }. Not an upsert column.
  const mintInputs = {};
  // A2 / EDGE_TOOLS U1 (2026-12-18): rows a downgrade rule took out of the mint (MODERATE/STRONG → below),
  // keyed by strike. Graded off the record in commodity_longshot_shadow (reason 'rule_downgrade') so a
  // "WATCH, still published and graded" rule never silently drops the pick from every ledger.
  const ruleDowngradeCandidates = [];
  // Loop v2 U5: strikes a promote rule lifted past the side gate this snapshot, with the state the
  // gate left them in — selectBestLiftedStrike() keeps one per event. Not an upsert column.
  const liftedStrikes = new Map();
  for (const rawMarket of snapshotMarkets) {
    if (rawMarket.floorStrike == null) continue;
    // quoteTsMs = when the book being priced was fetched, so the liquidity gate and
    // quote_age_seconds both speak about the price actually used.
    const market = { ...rawMarket, quoteTsMs: kalshiQuotedAtMs };
    const kSpot = market.floorStrike;
    const kEtf = afterHours ? null : kSpot * ratio;
    const ivResult = afterHours ? null : smile.ivAt(kEtf);
    const iv = ivResult?.iv ?? null;
    const ivSpeculative = !!ivResult?.speculative;

    let optProb = null;             // v1 risk-neutral
    let probPhysical = null;        // v2 physical-measure
    let probClock = null;           // v2 physical-measure on the variance clock (shadow)
    let rowMuUsed = muUsed;         // mu actually driving THIS row's physical prob
    let rowMuSource = muSource;     //   (TWAP warm-buffer path overrides below)
    let volEst = null;
    let sigmaBlendVal = null;
    let sigmaIvVal = null;
    let sigmaRv20Val = null;
    let sigmaSource = null;
    if (iv != null && iv > 0 && T > 0) {
      // Per-commodity dividend yield: silver/gold/oil/bitcoin all inherit the
      // global 0.0 (commodities + spot-BTC pay no cash dividend); SPX sets
      // 0.013 explicitly in commodities.js because SPY's ~1.3% dividend yield
      // materially shifts the risk-neutral drift for sub-hour expiries.
      const q = config.dividendYield ?? DIVIDEND_YIELD;
      volEst = estimateVol(iv, config.commodity);
      const sigmaIvBlend = volEst?.sigma_blend ?? iv;
      sigmaBlendVal = volEst?.sigma_blend ?? null;
      sigmaIvVal = volEst?.sigma_iv ?? iv;
      sigmaRv20Val = volEst?.sigma_rv20 ?? null;
      sigmaSource = volEst?.source ?? 'iv_only';
      // DRIFT SCALE (EDGE_MARKETS §2.4, 2026-08-31). `config.driftMuScale` of 0
      // zeroes the trailing-drift term for this commodity; 1 (the default) keeps
      // it. Same lever bitcoin already pulled for the short-horizon momentum mu
      // (BTC_MU_SCALE, thresholds.js) and for the same reason: a trailing
      // estimate that carries no information still DISPLACES the whole model
      // CDF, and displacement is what sets probabilities.
      //
      // Backtested before flipping, not asserted — 85 settled metals/oil events
      // replayed at ~24h to close, paired and bootstrapped CLUSTERED BY EVENT
      // (28 strikes share one event's spot/σ/μ, so row-level resampling would
      // have overstated certainty ~5x). Zeroing μ improved Brier with the 95% CI
      // entirely positive pooled [+0.00023, +0.00159] and on oil alone
      // [+0.00031, +0.00238]; gold and silver were directionally positive but
      // individually inconclusive at 15 events each.
      const muScale = config.driftMuScale ?? 1;
      const muForPhysical = muUsed != null ? muUsed * muScale : (RISK_FREE_RATE - q);
      // Sub-hour TWAP-settled commodities (KXBTCD): route through
      // probAboveTwap which integrates the Asian-window variance σ²(T-2τ/3)
      // and the drift period (T-τ/2). The σ + μ inputs differ depending on
      // whether we have a warm Pyth tick buffer:
      //
      //   • Warm buffer + config.useShortHorizonRv:
      //       σ_eff = α(T) × σ_rv_short + (1-α) × σ_iv_blend
      //       μ_eff = shStats.mu_annual  (RV-based intra-hour drift)
      //       probAboveTwap called with scale=1 — boost is folded into σ_eff.
      //
      //   • Cold buffer (eventColdBuffer): fall back to the σ × shortHorizon-
      //       VolScale ramp inside probAboveTwap. Rows downstream get
      //       quality_flag='cold_buffer' so the site reader can suppress.
      //
      //   • No twapWindowSeconds: silver/gold/oil/spx/copper — daily settles,
      //       standard probAboveStrike + probAboveStrikePhysical path.
      if (config.twapWindowSeconds != null) {
        let sigmaRiskNeutral = iv;
        let sigmaPhysical = sigmaIvBlend;
        let muPhysicalForTwap = muForPhysical;
        let twapScale = 1;
        const twapCapHours = shortHorizonCapHours;
        if (shStats != null) {
          sigmaRiskNeutral = alphaShortHorizon * shStats.sigma_annual + (1 - alphaShortHorizon) * iv;
          sigmaPhysical    = alphaShortHorizon * shStats.sigma_annual + (1 - alphaShortHorizon) * sigmaIvBlend;
          muPhysicalForTwap = resolveTwapMu({
            muRaw: shStats.mu_annual_raw,
            muClamped: shStats.mu_annual,
            scale: config.shortHorizonMuScale ?? BTC_MU_SCALE,
            capAnnual: config.shortHorizonMuCapAnnual ?? BTC_MU_CAP_ANNUAL,
          });
          rowMuUsed = muPhysicalForTwap;
          rowMuSource = `pyth_short_horizon_${config.shortHorizonLookbackMin ?? 15}m`;
          sigmaSource = `pyth_short_horizon_alpha_${alphaShortHorizon.toFixed(2)}`;
        } else if (eventColdBuffer) {
          // Cold-buffer fallback: use the old σ × shortHorizonVolScale ramp
          // inside probAboveTwap. scale > 1 only matters until T = capHours.
          twapScale = config.shortHorizonVolScale ?? 1;
        }
        optProb = probAboveTwap(
          spotPrice,
          kSpot,
          T,
          RISK_FREE_RATE - q,
          sigmaRiskNeutral,
          config.twapWindowSeconds,
          twapScale,
          twapCapHours,
        );
        probPhysical = probAboveTwap(
          spotPrice,
          kSpot,
          T,
          muPhysicalForTwap,
          sigmaPhysical,
          config.twapWindowSeconds,
          twapScale,
          twapCapHours,
        );
      } else {
        optProb = probAboveStrike(spotPrice, kSpot, T, RISK_FREE_RATE, q, iv);
        // Tphysical = T_clock when the clock governs (oil, U2), calendar T otherwise.
        probPhysical = probAboveStrikePhysical(spotPrice, kSpot, Tphysical, muForPhysical, sigmaIvBlend);
        // Same σ level, same μ, same strike and spot — only the clock differs.
        if (Tclock != null && Tclock > 0) {
          probClock = probAboveStrikePhysical(spotPrice, kSpot, Tclock, muForPhysical, sigmaIvBlend);
        }
      }
    } else if (afterHours && T > 0 && config.twapWindowSeconds != null) {
      // After-hours price-action read (B1 decisions 3–4): the TWAP path above with the options term replaced by the
      // 20-day realized number. No risk-neutral (options) prob; prob_physical carries the read, model_version stays
      // v2_physical so every reader keeps reading prob_physical.
      const q = config.dividendYield ?? DIVIDEND_YIELD;
      const muScale = config.driftMuScale ?? 1;
      let sigmaPhysical = rv20AfterHours;
      let muPhysicalForTwap = muUsed != null ? muUsed * muScale : (RISK_FREE_RATE - q);
      let twapScale = 1;
      if (shStats != null) {
        sigmaPhysical = alphaShortHorizon * shStats.sigma_annual + (1 - alphaShortHorizon) * rv20AfterHours;
        muPhysicalForTwap = resolveTwapMu({
          muRaw: shStats.mu_annual_raw,
          muClamped: shStats.mu_annual,
          scale: config.shortHorizonMuScale ?? BTC_MU_SCALE,
          capAnnual: config.shortHorizonMuCapAnnual ?? BTC_MU_CAP_ANNUAL,
        });
        rowMuUsed = muPhysicalForTwap;
        rowMuSource = `pyth_short_horizon_${config.shortHorizonLookbackMin ?? 15}m`;
      } else if (eventColdBuffer) {
        twapScale = config.shortHorizonVolScale ?? 1;
      }
      probPhysical = probAboveTwap(
        spotPrice,
        kSpot,
        T,
        muPhysicalForTwap,
        sigmaPhysical,
        config.twapWindowSeconds,
        twapScale,
        shortHorizonCapHours,
      );
      sigmaBlendVal = rv20AfterHours;
      sigmaRv20Val = rv20AfterHours;
      sigmaSource = `realized_15m_20d_alpha_${alphaShortHorizon.toFixed(2)}`;
    }

    const kalshiProb = kalshiYesImpliedProb(market);
    const kalshiView = classifyKalshiView(market);
    // Row-level suppression flag. Set when the Kalshi side has no usable
    // price (no live two-sided book + insufficient recent volume to trust
    // any standing print). Site reader filters quality_flag IS NULL, so a
    // flagged row exists in the table for audit but never reaches the UI —
    // kills the 8¢/60¢ phantom-edge artifact at the source instead of
    // shipping kalshi_yes=0 + a fake edge against the options-implied prob.
    let qualityFlag = null;
    if (kalshiProb == null) qualityFlag = 'kalshi_no_book';
    // Near-expiry degeneracy (BITCOIN_EDGE_MU_CAP_SATURATION_2026-08-13 §7.2).
    // As T → 0 the lognormal CDF collapses toward a step function while the
    // market still prices real uncertainty, so the "edge" is a numerical
    // artifact of the horizon, not a disagreement — model 0.0011 against a
    // two-sided 0.45/0.55 book is not a 54.9pp opportunity. The row still
    // persists (it is the only intraday history there is) but can never be
    // actionable, and every calibration study should exclude it.
    if (qualityFlag == null && nearExpiry) qualityFlag = 'near_expiry';
    // Cold-buffer flag: short-horizon RV was requested but Pyth buffer was
    // empty / stale this tick. Row uses the σ × shortHorizonVolScale fallback
    // — site reader suppresses these so the public surface stays clean.
    if (eventColdBuffer && qualityFlag == null) qualityFlag = 'cold_buffer';
    // Kalshi staleness guard (2026-06-10). kalshi_quoted_at is the actual fetch
    // time of the Kalshi book leg; spot + chain are live per snapshot. If the
    // book leg is more than KALSHI_MAX_SKEW_SECONDS behind this snapshot — the
    // per-snapshot refetch failed and we fell back to the discovery payload, or
    // the API is lagging — any computed edge is a leg-skew artifact. Suppress
    // like kalshi_no_book; the row persists for audit, the site reader hides it.
    if (
      qualityFlag == null &&
      kalshiSkewSeconds != null &&
      kalshiSkewSeconds > KALSHI_MAX_SKEW_SECONDS
    ) {
      qualityFlag = 'kalshi_stale';
    }

    let edge = null;
    if (optProb != null && kalshiProb != null && kalshiProb > 0) edge = optProb - kalshiProb;
    let physicalEdge = null;
    if (probPhysical != null && kalshiProb != null && kalshiProb > 0) physicalEdge = probPhysical - kalshiProb;

    // V2 cutover (2026-05-21). When config.useV2Cutover === true (silver/
    // gold/oil), the physical-measure edge drives direction/confidence/tier/
    // routing. Bitcoin (and any commodity without the flag) keeps V1
    // risk-neutral by construction — its runtime code path is byte-for-byte
    // unchanged. Graceful per-snapshot fallback: if drift estimator or
    // probAboveStrikePhysical returned null this tick, we silently revert
    // to V1 for that row. Always keep edge_pp column = V1 for backtest A/B.
    const v2Eligible = config.useV2Cutover === true;
    const v2Available = v2Eligible && physicalEdge != null && probPhysical != null;
    const activeModelVersion = v2Available ? 'v2_physical' : 'v1_riskneutral';

    // V2.1 calibration layer (§4.2). The governing map is stored on every v2
    // row — shadow AND active — so it can be scored before it is trusted.
    // v2Available already guarantees kalshiProb is non-null and > 0 (it is a
    // precondition of physicalEdge), so the calibrated edge below is safe.
    const calMap = getCalibrationMap(config.commodity);
    // The calibration maps were fitted on the options model; the after-hours read is a different model, uncalibrated.
    const calibratedProb = v2Available && !afterHours ? applyCalibration(calMap, probPhysical) : null;
    const calibrationMapId = calibratedProb != null ? calMap.id : null;
    // ACTIVE means calibration owns the decision: direction, edge, tier, alert
    // and the bot's sizing all read one basis. Shadow stores and observes only.
    const calGoverns = calibratedProb != null && calMap.active === true;

    const chosenEdge = calGoverns
      ? calibratedProb - kalshiProb
      : v2Available
        ? physicalEdge
        : edge;
    const chosenProb = calGoverns ? calibratedProb : v2Available ? probPhysical : optProb;

    // Quote age: how old the priced Kalshi book was at this snapshot. ~0 after a
    // good re-pull; the discovery book's real age when the re-pull failed.
    const quoteTsMs = market.quoteTsMs ?? null;
    const quoteAgeSeconds =
      quoteTsMs != null ? Math.max(0, Math.round((now.getTime() - quoteTsMs) / 1000)) : null;

    let direction = 'PASS';
    let confidence = 'skip';
    let rationale = null;
    // The edge THE POSITION ACTUALLY CLEARS — gross minus the ask-side spread
    // minus the Kalshi fee (§1.4). Null on every row that never reaches the
    // post-spread gate (no book, below the gross floor, or a commodity without
    // it enabled), which is honest: we did not compute one.
    let netEdgePp = null;
    // Which side gate stopped this row, for pass_reason (null when none did).
    let gateReason = null;
    // Loop v2 `promote` (EDGE_LOOP_V2 §2): the side + magnitude that CLEARED the side gate, before
    // the soft demotions below (liquidity, thin IV, tier ceiling, FRED, engine rules). null when
    // no side cleared — a promote can never invent a side the gate refused.
    let preGate = null;

    // (The old TWAP hard-guard block was removed 2026-05-22. The graduated
    // tier-ceiling logic further down — `config.tierCeilingByMinutes` —
    // demotes near-settlement signals through the existing tier ladder
    // instead of force-suppressing every row at a single threshold.)
    const minutesToClose = (closeMs - now.getTime()) / 60000;

    if (chosenEdge == null) {
      // Edge is null for two distinct reasons; before today both collapsed
      // to "Missing IV" which masked the more common cause (no Kalshi bid
      // on a thin strike). kalshiYesImpliedProb now returns null when
      // there is neither a two-sided book nor a recent in-band last print.
      if (chosenProb == null) {
        rationale = `Missing IV (could not interpolate from ${config.underlyingEtf} chain)`;
      } else if (kalshiProb == null) {
        rationale = 'No Kalshi quote (no live book + insufficient recent volume)';
      } else {
        rationale = 'No Kalshi quote (zero bid, no recent print)';
      }
    } else if (Math.abs(chosenEdge) < MIN_EDGE_PP) {
      // WATCH lean (2026-06-10). 0.03 ≤ |edge| < 0.05 on a real two-sided book
      // is a directional lean, not a BUY (those stay ≥5pp). confidence='watch';
      // direction stays PASS so it's excluded from topEdge/Discord. The read
      // side derives the lean side from the edge sign and renders an amber
      // WATCH chip. Requires an actual book (tight/live/wide) — a stale print or
      // no-market stays the old non-actionable 'low' so we never lean on a
      // ghost quote. Bitcoin-only via config.watchTierEnabled.
      const hasBook =
        kalshiView === 'tight_book' || kalshiView === 'live' || kalshiView === 'wide_spread';
      if (config.watchTierEnabled === true && Math.abs(chosenEdge) >= WATCH_EDGE_PP && hasBook) {
        confidence = 'watch';
        const leanYes = chosenEdge > 0;
        const modelPct = (chosenProb * 100).toFixed(0);
        const kpPct = (kalshiProb * 100).toFixed(0);
        const edgePct = Math.abs(chosenEdge * 100).toFixed(1);
        rationale =
          `WATCH lean ${leanYes ? 'YES' : 'NO'}: model implies ${modelPct}% vs market ${kpPct}% ` +
          `— ${edgePct}pp gap, below the ${(MIN_EDGE_PP * 100).toFixed(0)}pp BUY threshold. Lean, not actionable.`;
      } else {
        confidence = 'low';
        rationale = `Edge ${(chosenEdge * 100).toFixed(1)}pp below ${(MIN_EDGE_PP * 100).toFixed(0)}pp threshold`;
      }
    } else if (kalshiView === 'no_market') {
      rationale = 'No Kalshi market depth — cannot execute';
    } else {
      // Side selection + actionability. Default (silver/gold/oil, and any
      // commodity without the bitcoin post-spread gate): legacy symmetric path —
      // side from the edge sign, confidence magnitude = |edge|. Unchanged.
      let dirYes = chosenEdge > 0;
      let mag = Math.abs(chosenEdge);
      let buyOk = true;

      // Bitcoin-only post-spread gate (BITCOIN_EDGE_NO_SIDE_FIX_2026-06-16).
      // Replaces the symmetric |edge| < MIN_EDGE_PP gate + sign-only side pick.
      // Charges each side its actual ask-side spread off the live Kalshi book and
      // holds the NO side to a stricter floor. A gross |edge| that cleared
      // MIN_EDGE_PP but whose chosen side doesn't clear its POST-SPREAD floor is
      // NOT a BUY — emit PASS/low so both the bot (reads direction) and tool_picks
      // (trigger records only direction IN ('BUY YES','BUY NO')) skip it.
      if (config.postSpreadGate === true) {
        // YES-side favorite/longshot recalibration (TOOL_RECALIBRATION_ROUND2_2026-07-21).
        // A YES BUY at/above the favorite price line must clear the stricter
        // post-spread floor (the 85-92c model-saturation artifact — model 89.8%
        // vs realized 75.7% on the favorite band); a YES BUY under 15c is
        // suppressed outright (longshot band, 2/14 realized). Mid-band (20-70c)
        // YES keeps the 5pp floor — that band is the tool's entire realized profit.
        // Bitcoin-only via config; kill switch config.yesFavoriteEnabled reverts
        // to the symmetric YES floor without redeploying gate math.
        const yesFavEnabled = config.yesFavoriteEnabled ?? true;
        const { minEdgeYes, longshot: yesPriceLongshot } = resolveYesFloor({
          yesAsk: market.yesAsk,
          enabled: yesFavEnabled,
          favPrice: config.yesFavoritePrice ?? YES_FAVORITE_PRICE,
          favFloor: config.minEdgePpYesFavorite ?? MIN_EDGE_PP_YES_FAVORITE,
          midFloor: MIN_EDGE_PP,
          longshotMin: YES_LONGSHOT_PRICE_MIN,
        });

        const g = postSpreadSideGate({
          chosenProb,
          yesBid: market.yesBid,
          yesAsk: market.yesAsk,
          minEdgeYes,
          minEdgeNo: config.minEdgePpNoSide ?? MIN_EDGE_PP_NO,
          noSideEnabled: config.noSideEnabled ?? true,
          chargeFees: config.chargeFees === true,
        });

        // Longshot suppression: no YES BUYs under 15c, full stop.
        const yesLongshot = g.pass && g.dirYes && yesPriceLongshot;

        // Off-record NO evidence (2026-10-24, TOOL_RULES_AUDIT §1.2). The NO side
        // has been off since 07-27 on a retired model, so nothing on the current
        // model can ever re-test it — a self-sealing ban. Record what the NO side
        // would have cleared; selectNoSideShadow() keeps only rows that end the
        // snapshot as PASS, so this can never change a published row.
        if (config.noSideShadow === true && chosenEdge < 0 && g.noNet != null && !g.pass) {
          noSideCandidates.push({
            strike: kSpot,
            noNet: g.noNet,
            gross: chosenEdge,
            chosenProb,
            yesBid: market.yesBid ?? null,
            minutesToClose,
            calibrationGoverns: calGoverns,
          });
        }

        if (g.pass && !yesLongshot) {
          dirYes = g.dirYes;
          mag = g.netEdge; // confidence/tier reflect the post-spread, post-fee side edge
          netEdgePp = g.netEdge;
        } else {
          buyOk = false;
          direction = 'PASS';
          confidence = 'low';
          const grossPct = Math.abs(chosenEdge * 100).toFixed(1);
          const noFloor = config.minEdgePpNoSide ?? MIN_EDGE_PP_NO;
          gateReason = yesLongshot
            ? 'yes_longshot'
            : chosenEdge > 0
              ? 'yes_net_below_floor'
              : g.reason === 'no_side_disabled'
                ? 'no_side_disabled'
                : 'no_net_below_floor';
          if (yesLongshot) {
            rationale =
              `YES under ${(YES_LONGSHOT_PRICE_MIN * 100).toFixed(0)}¢ — longshot band ` +
              `suppressed (favorite-longshot recalibration 2026-07-21). Not actionable.`;
          } else if (chosenEdge > 0) {
            const netPct = g.yesNet != null ? (g.yesNet * 100).toFixed(1) : 'n/a';
            rationale =
              `YES underpriced by ${grossPct}pp gross, but only ${netPct}pp after the ` +
              `YES ask-side spread — below the ${(minEdgeYes * 100).toFixed(0)}pp net floor. Not actionable.`;
          } else if (g.reason === 'no_side_disabled') {
            // The row cleared the net NO floor; the kill switch stopped it, not the
            // floor. Say that, and do NOT lead with the gross edge — publishing
            // "NO underpriced by 17pp" as the headline on a side we decline to
            // trade reads as a tradeable number to anyone skimming the card.
            rationale =
              `NO side suppressed — the model's NO edge has not held up in live tracking, ` +
              `so we don't publish it as a signal pending recalibration. Not actionable.`;
          } else {
            const netPct = g.noNet != null ? (g.noNet * 100).toFixed(1) : 'n/a';
            rationale =
              `NO underpriced by ${grossPct}pp gross, but only ${netPct}pp after the ` +
              `NO ask-side spread — below the ${(noFloor * 100).toFixed(0)}pp net NO floor. Not actionable.`;
          }
        }
      }

      if (buyOk) {
        direction = dirYes ? 'BUY YES' : 'BUY NO';
        preGate = { dirYes, mag };
        rationale = buySentence(config, { strike: kSpot, prob: chosenProb, kalshiProb, dirYes });
        if (mag >= 0.15 && (kalshiView === 'live' || kalshiView === 'tight_book')) confidence = 'high';
        else if (
          mag >= 0.1 &&
          (kalshiView === 'live' || kalshiView === 'tight_book' || kalshiView === 'wide_spread')
        )
          confidence = 'medium';
        else confidence = 'low';
        if (kalshiView === 'stale_print') {
          confidence = 'low';
          rationale += ' (caveat: stale Kalshi print, low recent volume)';
        } else if (kalshiView === 'wide_spread') {
          rationale += ` (caveat: wide bid-ask $${(market.yesBid ?? 0).toFixed(2)}-$${(market.yesAsk ?? 0).toFixed(2)}; verify book depth before sizing)`;
          if (confidence === 'high') confidence = 'medium';
        }
        // Speculative IV cap (handoff §2.3): if the smile leaned on thin-volume
        // contracts (vol ≤ 150), demote actionable rows to 'low' so the site
        // renders advisory rather than tradeable.
        if (ivSpeculative && (confidence === 'high' || confidence === 'medium')) {
          confidence = 'low';
          rationale += ' (caveat: thin options volume on contributing strikes — IV may be unreliable)';
        }
        // V2 Phase 2 liquidity gate: any 'high'/'medium' assignment that fails
        // the explicit (volume, spread, quote age) gate gets demoted to 'low'.
        // Source-of-truth check that catches the 26 silver alerts that shipped
        // on kalshi_volume_24h=0 in May 2026 — the legacy kalshiView=tight_book
        // path didn't enforce a min-volume floor.
        const gate = passesLiquidityGate(market, now.getTime());
        if ((confidence === 'high' || confidence === 'medium') && !gate.ok) {
          confidence = 'low';
          rationale += ` (caveat: liquidity gate failed — ${gate.reason})`;
        }

        // 2026-05-21 unified bitcoin-edge fix (handoffs/BITCOIN_EDGE_KALSHI_STALE_QUOTE_FIX_2026-05-21.md).
        //
        // Edit D — Stale-print divergence ceiling. classifyKalshiView returns
        // 'stale_print' when there's a lastPrice but no live two-sided book +
        // recent volume. The options-implied prob is computed live from spot +
        // chain every snapshot — it cannot be stale by construction. A >25pp
        // gap is the signature of the 8c-vs-60c artifact: an ancient lastPrice
        // from a prior spot regime sitting on a thin or one-sided book. The
        // row stays in the table for audit; the quality_flag hides it from the
        // public surface (site reader filters quality_flag IS NULL).
        if (
          kalshiView === 'stale_print' &&
          chosenProb != null &&
          kalshiProb != null &&
          Math.abs(chosenProb - kalshiProb) > STALE_PRINT_DIVERGENCE_CEILING
        ) {
          qualityFlag = 'kalshi_stale_divergence';
          direction = 'PASS';
          confidence = 'skip';
          rationale =
            `kalshi: stale print ${(kalshiProb * 100).toFixed(0)}c diverges ` +
            `${(Math.abs(chosenProb - kalshiProb) * 100).toFixed(1)}pp from live ` +
            `model ${(chosenProb * 100).toFixed(0)}% — likely stale lastPrice from prior spot regime`;
        }

        // Edit E — Thin-book large-edge ceiling. passesLiquidityGate.ok=false
        // with a still-live bid/ask (kalshiView 'tight_book' or 'live') means
        // the MM is quoting both sides but volume_24h is below the floor — the
        // mid we computed against was a quote that may not have repriced since
        // the last actual trade. An |edge| above 10pp on a market that hasn't
        // traded is more likely a stale-MM-quote artifact than a real edge.
        // Sub-10pp edges remain visible as LOW (the existing demotion ran above).
        // Skip if Edit D already flagged the row.
        if (
          qualityFlag == null &&
          !gate.ok &&
          chosenEdge != null &&
          Math.abs(chosenEdge) > THIN_BOOK_EDGE_CEILING
        ) {
          qualityFlag = 'kalshi_thin_book_large_edge';
          direction = 'PASS';
          confidence = 'skip';
          rationale =
            `kalshi: ${gate.reason} + |edge|=${(Math.abs(chosenEdge) * 100).toFixed(1)}pp ` +
            `— thin-book mid likely stale relative to live model prob`;
        }
      }
    }

    // Sanity cap / defense-in-depth — T-scaled, ALL horizons (EDGE_MARKETS
    // §1.1, 2026-08-31; supersedes the 2026-06-10 ≤30min/25pp form). An |edge|
    // above max(15pp, 6·σ√τ) is a data fault or model saturation by
    // construction — near expiry σ√τ collapses, Φ(d₂) pins at 0/1, and the
    // residual gap is the book's tail premium, not information (the Friday
    // 99%-vs-79¢ gold STRONGs, observed live 2026-08-28; bitcoin's measured
    // version: claimed 0.794, realized 0.481). σ is whichever annualized vol
    // actually drove the model prob this row (blend preferred); when chosenEdge
    // is non-null the iv branch ran, so a σ is always available here.
    // Derivation of the 6·σ√τ form: thresholds.js EDGE_IMPLAUSIBLE_SIGMA_MULT.
    const implausibleSigma = sigmaBlendVal ?? sigmaIvVal ?? iv;
    // Tphysical: the cap is scaled by the distribution that produced the edge, so on
    // a governed (U2) oil row the clock's τ applies — calendar τ on every other row.
    const implausibleCeiling = edgeImplausibleThreshold(implausibleSigma, Tphysical);
    if (
      qualityFlag == null &&
      chosenEdge != null &&
      Math.abs(chosenEdge) > implausibleCeiling
    ) {
      qualityFlag = 'edge_implausible';
      rationale =
        `edge_implausible: |edge|=${(Math.abs(chosenEdge) * 100).toFixed(1)}pp exceeds ` +
        `${(implausibleCeiling * 100).toFixed(1)}pp ceiling (max(${(EDGE_IMPLAUSIBLE_FLOOR_PP * 100).toFixed(0)}pp, ` +
        `${EDGE_IMPLAUSIBLE_SIGMA_MULT}·σ√τ)) with ${minutesToClose.toFixed(1)}min to close ` +
        `— data fault or model saturation, not a tradeable edge`;
    }

    let fusedTierStr = chosenEdge != null ? fusedTier(Math.abs(chosenEdge)) : 'NO_EDGE';
    let tierInt = confidenceTierInt(fusedTierStr);

    // Graduated tier ceiling by minutes-to-close (replaces the old hard
    // minMinutesToClose guard 2026-05-22). The ladder encodes empirical
    // calibration realism: as T shrinks, the engine's prob estimate
    // becomes less reliable relative to Kalshi's order-flow-aware price.
    // Demotion routes through the same downgradeFusedTier helper the FRED
    // path uses, so the per-row push picks up the new tier + confidence
    // without extra wiring. The SPECULATIVE floor (default 2min) covers
    // the literal TWAP averaging window where the probability math is
    // genuinely undefined and gets tagged with quality_flag.
    if (config.tierCeilingByMinutes != null) {
      const ladder = config.tierCeilingByMinutes;
      let ceiling = null;
      if (ladder.SPECULATIVE != null && minutesToClose < ladder.SPECULATIVE) ceiling = 'NO_EDGE';
      else if (ladder.MODERATE != null && minutesToClose < ladder.MODERATE) ceiling = 'SPECULATIVE';
      else if (ladder.STRONG != null && minutesToClose < ladder.STRONG) ceiling = 'MODERATE';
      if (ceiling != null) {
        const TIER_ORDER = { NO_EDGE: 0, SPECULATIVE: 1, MODERATE: 2, STRONG: 3 };
        const before = fusedTierStr;
        if ((TIER_ORDER[fusedTierStr] ?? 0) > (TIER_ORDER[ceiling] ?? 0)) {
          const notches = (TIER_ORDER[before] ?? 0) - (TIER_ORDER[ceiling] ?? 0);
          fusedTierStr = ceiling;
          tierInt = confidenceTierInt(fusedTierStr);
          for (let i = 0; i < notches; i++) confidence = downgradeLegacyConfidence(confidence);
          if (fusedTierStr === 'NO_EDGE') {
            direction = 'PASS';
            confidence = 'skip';
            if (qualityFlag == null) qualityFlag = 'twap_settle_window';
          }
          const ceilingLabel = ceiling === 'NO_EDGE' ? 'PASS' : ceiling;
          rationale = (rationale ?? '') + ` (tier capped at ${ceilingLabel} — ${minutesToClose.toFixed(1)}min to close)`;
        }
      }
    }

    // FRED Phase 5 — demote tier/confidence one notch when realtime spot
    // diverges from FRED daily close beyond the threshold. SPECULATIVE
    // collapses to NO_EDGE (suppress) and direction reverts to PASS so the
    // actionable filter drops it.
    if (divergenceWarning) {
      fusedTierStr = downgradeFusedTier(fusedTierStr);
      tierInt = confidenceTierInt(fusedTierStr);
      confidence = downgradeLegacyConfidence(confidence);
      if (fusedTierStr === 'NO_EDGE') direction = 'PASS';
      const caveat = ` (caveat: ${spotWarningReason ?? 'realtime spot feed suspect'} — tier demoted)`;
      rationale = (rationale ?? '') + caveat;
    }

    // Hard-suppress normalization (2026-06-10). Any flag in HARD_SUPPRESS_FLAGS
    // means the row is non-tradeable; force PASS/skip so a consumer that doesn't
    // filter quality_flag can't surface a phantom BUY. No-op for flags whose
    // guard already set PASS — just closes the gap for kalshi_stale /
    // edge_implausible, which set only the flag above.
    if (HARD_SUPPRESS_FLAGS.has(qualityFlag) && (direction !== 'PASS' || confidence === 'watch')) {
      direction = 'PASS';
      confidence = 'skip';
    }

    // Loop-engine rule consumption (LOOP_ENGINE_RULES §PR6). Applied LAST, so a
    // rule can only ever narrow what the engine was already going to publish —
    // it can suppress or demote, never create or upgrade. No-op unless the kill
    // switch is on AND an active rule matches every key of its condition.
    // Every application is tagged in the rationale with the rule ids.
    // Loop v2 (EDGE_LOOP_V2_2026-11-09 §2, U4a): the context carries the ET clock, the
    // side cost, the gross edge in pp and the pre-rules tier; `promote` lifts the SOFT
    // demotions on a row whose side cleared the gate (never a quality flag, never the
    // entry floor, which runs after this and is DB-enforced too); `alert` tags a hot pot.
    const ruleVerdict = applyEngineRules(ruleContext({
      // After hours: scope 'bitcoin-edge-afterhours' (engine-rules.js COMMODITY_TO_SLUG), never bitcoin-edge's rules.
      commodity: afterHours ? `${config.commodity}-afterhours` : config.commodity,
      now,
      // The direction computed above, pre-rules -- lets a rule target one side
      // of a price band (see PREDICATE_KEYS note on 'direction').
      direction,
      kalshiYes: kalshiProb,
      chosenEdge,
      fusedTier: fusedTierStr,
      minutesToClose,
    }));
    let ruleHotPot = null;
    if (ruleVerdict.matched.length > 0) {
      if (ruleVerdict.suppress) {
        direction = 'PASS';
        confidence = 'skip';
        fusedTierStr = 'NO_EDGE';
        tierInt = confidenceTierInt(fusedTierStr);
      } else {
        if (ruleVerdict.promote && preGate && qualityFlag == null && chosenEdge != null) {
          // Publish as a PLAY past the local soft gates: side and tier as the side gate left
          // them. The legacy confidence is raised only out of 'skip' — the mint reads the
          // fused tier (GATE 1), the board reads confidence as advisory.
          direction = preGate.dirYes ? 'BUY YES' : 'BUY NO';
          fusedTierStr = fusedTier(Math.abs(chosenEdge));
          tierInt = confidenceTierInt(fusedTierStr);
          if (confidence === 'skip') confidence = 'low';
          rationale = `${rationale ?? ''} (promoted by rule — local soft gates lifted)`.trim();
        } else if (
          ruleVerdict.promote && ruleVerdict.liftSideGate && !preGate && qualityFlag == null &&
          chosenEdge != null && SOFT_SIDE_GATE_REASONS.has(gateReason)
        ) {
          // EDGE_LOOP_V2 U5 (S8): the September metals publish path, under a rule — the side gate
          // refused this strike on a NET floor / the longshot band / the NO kill switch, the gross
          // |edge| matched the rule, so the side comes from the edge sign and the tier from the
          // gross, exactly as before 2026-08-31. One lifted strike per event survives
          // (selectBestLiftedStrike); the 40c entry floor and every quality flag still apply.
          liftedStrikes.set(String(kSpot), {
            prior: {
              direction, confidence, fused_confidence: fusedTierStr, rationale,
              pass_reason: passReasonFor({
                direction, qualityFlag, entryFloor: false, gateReason, edge: chosenEdge, noMarket: kalshiView === 'no_market',
              }),
            },
          });
          direction = chosenEdge > 0 ? 'BUY YES' : 'BUY NO';
          fusedTierStr = fusedTier(Math.abs(chosenEdge));
          tierInt = confidenceTierInt(fusedTierStr);
          confidence = Math.abs(chosenEdge) >= 0.10 ? 'medium' : 'low';
          gateReason = null;
          rationale = `${rationale ?? ''} (promoted by rule — side gate lifted on ${(Math.abs(chosenEdge) * 100).toFixed(1)}pp gross)`.trim();
        }
        if (ruleVerdict.downgrade) {
          const before = { direction, tier: fusedTierStr };
          fusedTierStr = downgradedTier(fusedTierStr, ruleVerdict.capTier, downgradeFusedTier);
          tierInt = confidenceTierInt(fusedTierStr);
          confidence = downgradeLegacyConfidence(confidence);
          if (ruleVerdict.capTier && confidence === 'medium' && fusedTierStr !== 'MODERATE' && fusedTierStr !== 'STRONG') confidence = 'low';
          if (fusedTierStr === 'NO_EDGE') direction = 'PASS';
          const mintable = (t) => t === 'MODERATE' || t === 'STRONG';
          if (mintable(before.tier) && !mintable(fusedTierStr) && (before.direction === 'BUY YES' || before.direction === 'BUY NO')) {
            ruleDowngradeCandidates.push({
              strike: kSpot,
              direction: before.direction,
              tier: before.tier,
              minutesToClose,
              ruleIds: ruleVerdict.ruleIds,
            });
          }
        }
        if (ruleVerdict.alert) ruleHotPot = ruleVerdict.hotPot;
      }
      rationale = `${rationale ?? ''} ${ruleVerdict.note}`.trim();
      // Off-row tags for the minted pick (regime_tags.rules / hot_pot) — keyed by strike so
      // no extra column rides into the commodity_edge_signals upsert.
      ruleTags[String(kSpot)] = { rules: ruleVerdict.ruleIds, hot_pot: ruleHotPot };
    }

    mintInputs[String(kSpot)] = { ticker: market.ticker, implausibleCeiling, lifted: liftedStrikes.has(String(kSpot)) };
    rows.push({
      snapshot_at: now.toISOString(),
      kalshi_quoted_at: kalshiQuotedAtIso,
      commodity: config.commodity,
      event_ticker: event.eventTicker,
      event_close_at: new Date(closeMs).toISOString(),
      strike: kSpot,
      // kalshi_yes column is NOT NULL — persist 0 when there is no usable
      // price; quality_flag='kalshi_no_book' (set above) tells the site reader
      // to suppress the row even though it exists for audit.
      kalshi_yes: kalshiProb ?? 0,
      kalshi_yes_bid: market.yesBid ?? null,
      kalshi_yes_ask: market.yesAsk ?? null,
      kalshi_volume_24h: Math.round(market.volume24h ?? 0),
      kalshi_open_int: Math.round(market.openInterest ?? 0),
      ...(afterHours ? { snapshot_type: 'after_hours' } : {}),
      options_iv: iv ?? null,
      options_prob: optProb ?? null,
      edge_pp: edge ?? null,                  // V1 frozen for backtest A/B
      fused_edge_pp: chosenEdge ?? null,       // V2 active when useV2Cutover=true; drives Discord routing + fusedTier
      // What the trade nets after BOTH costs. `fused_edge_pp` stays the gross
      // model-vs-market gap so the backtest A/B keeps its basis; this is the
      // figure the tier is computed from wherever chargeFees is on.
      net_edge_pp: netEdgePp,
      direction,
      confidence,
      fused_confidence: fusedTierStr,
      rationale,
      quality_flag: qualityFlag,
      pass_reason: passReasonFor({
        direction,
        qualityFlag,
        entryFloor: false,
        gateReason,
        edge: chosenEdge,
        noMarket: kalshiView === 'no_market',
      }),
      // ⛔ THE PUBLIC COLUMNS CARRY THE PUBLIC BASKET. On bitcoin the model priced
      // on `btcSpot.ref` (the CF Benchmarks index, licensed) while these two
      // columns are read by /api/tools/bitcoin-edge, the widgets and the alerts
      // payload — so they get `btcSpot.pub`. Every other commodity is unchanged:
      // btcSpot is null and these fall through to `spot`.
      spot_price: btcSpot ? btcSpot.pub.price : spotPrice,
      spot_source: btcSpot ? btcSpot.pubSource : spot.source,
      // ⛔ INTERNAL ONLY (OPRA-class). The reference we actually priced on. Never
      // mapped into a payload — enforced site-side by `npm run lint:source-mask`.
      ref_spot: btcSpot ? btcSpot.ref.price : null,
      ref_spot_source: btcSpot ? btcSpot.refSource : null,
      ref_spot_age_s: btcSpot ? btcSpot.refAgeS : null,
      underlying_etf: config.underlyingEtf,
      underlying_price: etfPrice,
      fred_divergence_bp: fredDivergenceBp,
      divergence_warning: divergenceWarning,
      // V2 physical-measure writes. model_version says which model owns the
      // chosen direction/confidence for THIS row (v2_physical once the
      // commodity's useV2Cutover is on and the physical inputs resolved;
      // v1_riskneutral otherwise). mu_used/mu_source record the mu that
      // actually drove prob_physical — on the warm TWAP path that is the
      // short-horizon momentum mu, not the 60d drift estimator.
      prob_physical: probPhysical,
      physical_edge_pp: physicalEdge,
      // Derived model output, same OPRA license class as prob_physical /
      // options_prob — publishable. Non-null on warm v2 rows once a map exists.
      calibrated_prob: calibratedProb,
      calibration_map_id: calibrationMapId,
      // Shadow variance-clock probability — gold/silver only. The key is ABSENT
      // on every other commodity so their rows stay byte-identical (golden test).
      ...(config.varianceClock === true ? { prob_clock: probClock } : {}),
      mu_used: rowMuUsed,
      mu_source: rowMuSource,
      mu_confidence: muConfidence,
      sigma_blend: sigmaBlendVal,
      sigma_iv: sigmaIvVal,
      sigma_rv20: sigmaRv20Val,
      sigma_source: sigmaSource,
      quote_age_seconds: quoteAgeSeconds,
      model_version: activeModelVersion,
    });
  }

  // Loop v2 U5: one rule-lifted BUY per event — the best gross strike; the rest go back to the gate.
  selectBestLiftedStrike(rows, liftedStrikes);

  // ---- Event-level smile-vs-Kalshi sanity check (2026-05-22) ----
  // If our prob curve across strikes doesn't even rank-correlate with
  // Kalshi's, that's a fundamental model failure for this event — not a
  // tradeable edge. Spearman is robust to scale/curvature differences;
  // we only fail when the SHAPE disagrees. Threshold tuned conservatively
  // so smile + Kalshi can disagree on levels (a real edge) without
  // tripping the suppress.
  let smileKalshiCorr = null;
  if (config.smileKalshiCorrCheck === true) {
    const usable = rows.filter(
      (r) =>
        r.options_prob != null &&
        r.kalshi_yes != null &&
        r.kalshi_yes > 0.05 &&
        r.kalshi_yes < 0.95 &&
        r.quality_flag == null,
    );
    if (usable.length >= 4) {
      smileKalshiCorr = spearmanCorr(
        usable.map((r) => r.options_prob),
        usable.map((r) => r.kalshi_yes),
      );
      if (Number.isFinite(smileKalshiCorr) && smileKalshiCorr < 0.5) {
        for (const r of rows) {
          r.quality_flag = r.quality_flag ?? 'smile_kalshi_diverged';
          if (r.pass_reason !== 'implausible_ceiling') r.pass_reason = 'hard_suppress';
          r.direction = 'PASS';
          r.confidence = 'skip';
          r.fused_confidence = 'NO_EDGE';
          r.rationale =
            (r.rationale ?? '') +
            ` (event-level: engine-prob vs Kalshi-prob Spearman ${smileKalshiCorr.toFixed(2)} — surface diverges, all signals suppressed)`;
        }
      } else if (Number.isFinite(smileKalshiCorr) && smileKalshiCorr < 0.7) {
        for (const r of rows) {
          if (r.fused_confidence === 'STRONG' || r.fused_confidence === 'MODERATE' || r.fused_confidence === 'SPECULATIVE') {
            r.fused_confidence = downgradeFusedTier(r.fused_confidence);
            r.confidence = downgradeLegacyConfidence(r.confidence);
            if (r.fused_confidence === 'NO_EDGE') {
              if (r.direction !== 'PASS') r.pass_reason = 'fused_no_edge';
              r.direction = 'PASS';
              r.confidence = 'skip';
            }
            r.rationale =
              (r.rationale ?? '') +
              ` (event-level: engine-prob vs Kalshi-prob Spearman ${smileKalshiCorr.toFixed(2)} — surface partly diverged, tier demoted)`;
          }
        }
      }
    }
  }

  // ---- Snapshot guards (handoff: SILVER_EDGE_GUARDS_2026-05-15) ----
  // Per-row IV cap first (so one bad strike doesn't kill the snapshot).
  const ivCapped = rows.filter((r) => r.options_iv == null || r.options_iv <= IV_HARD_CAP);
  const ivDropped = rows.length - ivCapped.length;
  if (ivDropped > 0) {
    console.warn(
      `[${config.commodity}] iv_cap dropped ${ivDropped} row(s) with options_iv > ${IV_HARD_CAP}`,
    );
  }

  maybeResetSessionFlags(now);
  const validation = validateSnapshot(ivCapped, {
    commodity: config.commodity,
    spotSource: spot.source,
  });
  if (!validation.ok) {
    console.warn(
      `[${config.commodity}] snapshot guard rejected (${validation.reason}): ${JSON.stringify(validation.detail)}`,
    );
    // Fire telemetry async; do not await — the engine moves on to the next tick.
    recordGuardRejection(config.commodity, validation.reason, validation.detail).catch(() => {});
    return null;
  }
  // First clean write of the session — unlatch Guard B so mid-session
  // prev_close_bridge fallbacks are tolerated.
  firstSnapshotWritten.set(config.commodity, true);
  recordGuardOk(config.commodity).catch(() => {});

  // Entry-cost floor (2026-10-02) — see ENTRY_COST_FLOOR in thresholds.js.
  // Applied last, after every other gate, so it only ever narrows what would
  // have been published. The original direction/tiers ride in entry_floor:
  // demoting alone would erase the side the shadow ledger grades.
  applyEntryFloor(ivCapped);
  const noSideShadow = config.noSideShadow === true
    ? selectNoSideShadow(noSideCandidates, ivCapped)
    : [];
  const ruleDowngradeShadow = afterHours ? [] : selectRuleDowngradeShadow(ruleDowngradeCandidates, ivCapped, config);

  // Max entry (2026-10-23): the price range this engine's own BUY rule still
  // passes in, stamped on every BUY row so the pick mint, the alert and the
  // board all carry it. Last, so it only ever describes a row that is a play.
  stampEntryRange(ivCapped, config);

  const filteredRows = ivCapped;
  // Dealer gamma — uses the same ETF chain + spot + T already in scope. UNIQUE
  // (commodity, snapshot_date) on commodity_gamma_snapshots means intraday
  // ticks update the same row; tomorrow gets a new one.
  const gamma = afterHours ? null : computeDealerGamma({
    contracts: chain.contracts,
    etfSpot: etfPrice,
    T,
    riskFreeRate: RISK_FREE_RATE,
    dividendYield: config.dividendYield ?? DIVIDEND_YIELD,
  });

  const { topEdge, topTier, topTierInt } = topOf(filteredRows, divergenceWarning);

  return {
    meta: {
      commodity: config.commodity,
      eventTicker: event.eventTicker,
      eventCloseAt: new Date(closeMs).toISOString(),
      spotPrice,
      etfPrice,
      atmIv: afterHours ? null : smile.atmIv,
      generatedAt: now.toISOString(),
      hoursToClose: (closeMs - now.getTime()) / 3.6e6,
      strikeCount: filteredRows.length,
      // True when this snapshot sits inside config.minSecondsToClose. The caller
      // uses it to SKIP the primary upsert — see the note on the near_expiry flag
      // below and in src/index.js.
      nearExpiry,
      secondsToClose,
      // When the spot was last published (bridged oil: the proxy's last print;
      // metals: the quote's own timestamp). index.js's mint guard reads the age.
      spotSource: spot.source ?? null,
      spotPublishTimeMs: Number.isFinite(spot.publishTimeMs) ? spot.publishTimeMs : null,
      spotAgeS: spotAgeMs != null ? Math.round(spotAgeMs / 1000) : null,
      topEdge,
      topTier,
      topTierInt,
      spotLabel: config.spotLabel,
      // What a PUBLIC surface prints next to spotLabel (Discord embed, /health, the
      // alerts ledger). NEVER spotPrice for these two:
      //   · metals — spotPrice is the vendor quote; print Kalshi's locked 15-minute
      //     reference instead (null when no window is open → the field is omitted);
      //   · bitcoin — spotPrice is btcSpot.REF, the licensed CF Benchmarks index
      //     whenever the CF feed is armed (it is, 2026-09-23); print btcSpot.pub,
      //     the public exchange basket — the same number the payload rows carry.
      publicPrice:
        config.publicPriceSource === 'kalshi_15m_reference'
          ? getMetals15mReference(config.commodity)?.price ?? null
          : btcSpot
            ? btcSpot.pub.price
            : spotPrice,
      // Does calibration OWN the decision for this commodity right now? The
      // alert tier ceiling keys on this, not on the presence of a
      // calibrated_prob — shadow rows carry one while decisions still run on
      // the raw model, and lifting the ceiling then would resume STRONG alerts
      // on uncalibrated edges (§4.5 read literally would do exactly that).
      calibrationActive: isCalibrationActive(config.commodity),
      gamma,
      // The raw per-contract chain, passed through for the append-only capture in
      // index.js (BITCOIN_EDGE_DIRECTIONAL_THESIS_2026-09-09 §5 step 1). NOTE this
      // is the chain AFTER the provider's delta (0.15-0.85) and quality filters,
      // which is what the engine itself sees — so the far-OTM wings, where
      // directional call buying tends to show up first, are already truncated.
      // Widening the fetch is a separate (vendor-cost) decision; capturing what we
      // already have costs nothing and is strictly better than discarding it.
      chainContracts: afterHours ? [] : chain.contracts,
      // B1: an after-hours price-action snapshot — index.js skips chain capture, gamma, Discord, the mint post and
      // the revalidate for it.
      afterHours,
      underlyingEtf: config.underlyingEtf,
      fredDivergenceBp,
      fredObservationDate,
      divergenceWarning,
      smileKalshiCorr,
      // U2: which clock priced prob_physical this snapshot ('variance_clock' | 'calendar').
      clockGoverns,
      clockMapId: clockGoverns ? clockRow.id : null,
      shortHorizon: shStats == null
        ? { source: eventColdBuffer ? 'cold_buffer' : 'disabled', alpha: alphaShortHorizon }
        : {
            source: shStats.source,
            sigma_annual: shStats.sigma_annual,
            mu_annual: shStats.mu_annual,
            nTicks: shStats.nTicks,
            lookbackActualMin: shStats.lookbackActualMin,
            alpha: alphaShortHorizon,
          },
    },
    rows: filteredRows,
    // Loop v2 rule tags per strike (see ruleTags above); {} when no rule matched.
    ruleTags,
    // Per-strike inputs for the publish-time re-read (mint-guard.js recheckMint).
    mintInputs,
    // Off-record NO-side shadow rows for commodity_longshot_shadow (reason
    // 'no_side'); [] unless config.noSideShadow. Written by index.js, never
    // upserted into commodity_edge_signals, so the mint can't see them.
    noSideShadow,
    // A2: rows a downgrade rule took out of the mint, graded off the record (reason 'rule_downgrade').
    ruleDowngradeShadow,
  };
}

/**
 * The snapshot's headline edge and its tier. V2 cutover: reads fused_edge_pp (= V2 when
 * useV2Cutover is on, = V1 when off or when V2 fell back), because Discord routing keys off
 * meta.topTier. Divergence demotes the tier the same way the per-row tiers were demoted.
 */
export function topOf(rows, divergenceWarning) {
  const actionable = rows.filter((r) => r.fused_edge_pp != null && (r.direction === 'BUY YES' || r.direction === 'BUY NO'));
  const topEdge = actionable.length > 0
    ? actionable.reduce((best, cur) => (Math.abs(cur.fused_edge_pp) > Math.abs(best.fused_edge_pp) ? cur : best))
    : null;
  const raw = topEdge ? fusedTier(Math.abs(topEdge.fused_edge_pp)) : 'NO_EDGE';
  const topTier = divergenceWarning ? downgradeFusedTier(raw) : raw;
  return { topEdge, topTier, topTierInt: confidenceTierInt(topTier) };
}

/** P(YES) that drove a row's direction: calibrated when the map governs, physical under V2, else risk-neutral. */
export function decidingProb(r, config) {
  if (isCalibrationActive(config.commodity) && r.calibrated_prob != null) return r.calibrated_prob;
  return String(r.model_version ?? '').startsWith('v2_physical') && r.prob_physical != null
    ? r.prob_physical
    : r.options_prob;
}

const TIER_RANK = { NO_EDGE: 0, SPECULATIVE: 1, MODERATE: 2, STRONG: 3 };
const cents = (p) => (p == null ? '-' : String(Math.round(p * 1000) / 10));

/**
 * Re-price ONE published-to-be BUY row, in place, at a Kalshi book read just now
 * (EDGE_STALE_KALSHI_PRICE Q2). The model probability, the fee function and every floor are
 * the ones computeSnapshot used; only the price is new. It can narrow, never widen: the side
 * cannot flip and the tier cannot rise.
 *
 * Returns null when the row still stands as a play, else a short reason. A row that fails is
 * left as PASS at the NEW price (or as the entry-floor WATCH, when that is the floor it hit).
 * `inputs` = snap.mintInputs[strike]; `ruleIds` = the rules that already touched the row.
 */
export function repriceBuyRow(r, fresh, fetchedAtMs, config, { inputs = {}, ruleIds = [], afterHours = false } = {}) {
  const dirYes = r.direction === 'BUY YES';
  const stamp = () => {
    r.kalshi_quoted_at = new Date(fetchedAtMs).toISOString();
    r.quote_age_seconds = Math.max(0, Math.round((Date.parse(r.snapshot_at) - fetchedAtMs) / 1000));
  };
  const kalshiProb = kalshiYesImpliedProb(fresh);
  if (kalshiProb != null && fresh.yesBid === r.kalshi_yes_bid && fresh.yesAsk === r.kalshi_yes_ask && kalshiProb === r.kalshi_yes) {
    stamp();
    return null; // same price: the row stands exactly as computed
  }
  if (kalshiProb == null || !(fresh.yesBid > 0) || !(fresh.yesAsk > 0)) {
    r.kalshi_yes_bid = fresh.yesBid;
    r.kalshi_yes_ask = fresh.yesAsk;
    return failMint(r, 'no two-sided Kalshi book', 'hard_suppress');
  }

  const prob = Number(decidingProb(r, config));
  const edge = prob - kalshiProb;
  const oldSentence = buySentence(config, { strike: r.strike, prob, kalshiProb: r.kalshi_yes, dirYes });
  const newSentence = buySentence(config, { strike: r.strike, prob, kalshiProb, dirYes });
  stamp();
  r.kalshi_yes = kalshiProb;
  r.kalshi_yes_bid = fresh.yesBid;
  r.kalshi_yes_ask = fresh.yesAsk;
  r.kalshi_volume_24h = Math.round(fresh.volume24h ?? 0);
  r.kalshi_open_int = Math.round(fresh.openInterest ?? 0);
  r.edge_pp = r.options_prob == null ? null : r.options_prob - kalshiProb;
  r.physical_edge_pp = r.prob_physical == null ? null : r.prob_physical - kalshiProb;
  r.fused_edge_pp = edge;
  r.net_edge_pp = null;

  // Not `<`: a NaN edge has to fail too.
  if (!(Math.abs(edge) >= MIN_EDGE_PP)) return failMint(r, `gross edge ${(edge * 100).toFixed(1)}pp`, 'edge_under_5pp');
  if (edge > 0 !== dirYes) return failMint(r, 'the edge changed sides', dirYes ? 'yes_net_below_floor' : 'no_net_below_floor');
  if (inputs.implausibleCeiling != null && Math.abs(edge) > inputs.implausibleCeiling) {
    return failMint(r, `gross edge ${(edge * 100).toFixed(1)}pp is over the plausible ceiling`, 'implausible_ceiling');
  }
  const gate = passesLiquidityGate(fresh);
  if (!gate.ok && Math.abs(edge) > THIN_BOOK_EDGE_CEILING) return failMint(r, gate.reason, 'hard_suppress');

  const tier = TIER_RANK[fusedTier(Math.abs(edge))] < (TIER_RANK[r.fused_confidence] ?? 0) ? fusedTier(Math.abs(edge)) : r.fused_confidence;
  const verdict = applyEngineRules(ruleContext({
    commodity: afterHours ? `${config.commodity}-afterhours` : config.commodity,
    now: new Date(r.snapshot_at),
    // A lifted row was a PASS when its rule matched (see SOFT_SIDE_GATE_REASONS).
    direction: inputs.lifted ? 'PASS' : r.direction,
    kalshiYes: kalshiProb,
    chosenEdge: edge,
    fusedTier: tier,
    minutesToClose: (Date.parse(r.event_close_at) - Date.parse(r.snapshot_at)) / 60000,
  }));
  const newRule = verdict.ruleIds.some((id) => !ruleIds.includes(id));
  if (verdict.suppress || (verdict.downgrade && newRule)) return failMint(r, 'an engine rule blocks this price', 'fused_no_edge');

  if (inputs.lifted) {
    // This row never cleared the side gate: a rule lifted it. Its floor is that rule.
    if (!verdict.liftSideGate) return failMint(r, 'the rule that lifted it does not match this price', dirYes ? 'yes_net_below_floor' : 'no_net_below_floor');
  } else if (config.postSpreadGate === true) {
    const { minEdgeYes, longshot } = resolveYesFloor({
      yesAsk: fresh.yesAsk,
      enabled: config.yesFavoriteEnabled ?? true,
      favPrice: config.yesFavoritePrice ?? YES_FAVORITE_PRICE,
      favFloor: config.minEdgePpYesFavorite ?? MIN_EDGE_PP_YES_FAVORITE,
      midFloor: MIN_EDGE_PP,
      longshotMin: YES_LONGSHOT_PRICE_MIN,
    });
    const minEdgeNo = config.minEdgePpNoSide ?? MIN_EDGE_PP_NO;
    const g = postSpreadSideGate({
      chosenProb: prob,
      yesBid: fresh.yesBid,
      yesAsk: fresh.yesAsk,
      minEdgeYes,
      minEdgeNo,
      noSideEnabled: config.noSideEnabled ?? true,
      chargeFees: config.chargeFees === true,
    });
    if (dirYes && longshot) return failMint(r, 'YES under the longshot price', 'yes_longshot');
    if (!g.pass || g.dirYes !== dirYes) {
      const net = dirYes ? g.yesNet : g.noNet;
      return failMint(
        r,
        `net edge ${(net * 100).toFixed(1)}pp, floor ${((dirYes ? minEdgeYes : minEdgeNo) * 100).toFixed(0)}pp`,
        dirYes ? 'yes_net_below_floor' : 'no_net_below_floor',
      );
    }
    r.net_edge_pp = g.netEdge;
  }

  r.fused_confidence = tier;
  if (r.net_edge_pp != null) {
    if (r.confidence === 'high' && r.net_edge_pp < 0.15) r.confidence = 'medium';
    if (r.confidence === 'medium' && r.net_edge_pp < 0.1) r.confidence = 'low';
  }
  const text = r.rationale ?? '';
  r.rationale = text.includes(oldSentence)
    ? text.replace(oldSentence, () => newSentence)
    : `${text} (read again at publish: market ${(kalshiProb * 100).toFixed(0)}%)`.trim();
  applyEntryFloor([r]);
  if (r.direction === 'PASS') {
    delete r.max_entry_cents;
    delete r.min_entry_cents;
    return 'under the entry floor';
  }
  return null;
}

/** Turn a BUY row into a PASS because the publish-time re-read refused it. Returns the reason. */
export function failMint(r, reason, passReason = 'fused_no_edge') {
  r.direction = 'PASS';
  r.confidence = 'skip';
  r.fused_confidence = 'NO_EDGE';
  r.pass_reason = passReason;
  delete r.max_entry_cents;
  delete r.min_entry_cents;
  r.rationale = `Not a play: Kalshi read again before publishing (${cents(r.kalshi_yes_bid)}/${cents(r.kalshi_yes_ask)}¢), ${reason}.`;
  return reason;
}

export const __test__ = {
  buildIvSmile,
  postSpreadSideGate,
  resolveYesFloor,
  resolveTwapMu,
  kalshiYesImpliedProb,
  classifyKalshiView,
  passesLiquidityGate,
  validateSnapshot,
  smileCoherenceCheck,
  spearmanCorr,
  IV_HARD_CAP,
  MIN_STRIKES_PER_SNAPSHOT,
  // Test seam: lets unit tests force the first-snapshot flag.
  _firstSnapshotWritten: firstSnapshotWritten,
};

// Off-record NO-side shadow (2026-10-24). The gates a NO pick would have had to
// clear if the side were on, each mirroring the published path: the NO net-of-
// spread-and-fee edge (logged from 5pp so the 5pp and the coded 10pp cut can be
// read side by side; `clears_no_floor` marks the 10pp rows), the fused-tier
// MODERATE gross edge (7pp), the MODERATE minutes-to-close ceiling (10 min), the
// 40c entry floor on the side's cost at the published YES price, a clean
// quality_flag, and a row that ended the snapshot as PASS for a NO-side reason.
export const NO_SIDE_SHADOW = Object.freeze({
  minNetEdge: 0.05,
  minGrossEdge: 0.07,
  minMinutesToClose: 10,
  minCost: ENTRY_COST_FLOOR,
  noFloor: MIN_EDGE_PP_NO,
});

const SHADOW_TOOL_SLUG = { silver: 'silver-edge', gold: 'gold-edge', oil: 'oil-edge', bitcoin: 'bitcoin-edge' };

/**
 * Pure (A2 / EDGE_TOOLS U1, 2026-12-18). Rows a downgrade rule moved below the mint → off-record shadow rows
 * (reason 'rule_downgrade'), only where the row would otherwise have been minted: a clean quality_flag, a side
 * cost at or above the 40¢ entry floor, and within the mint's horizon (1 day for bitcoin, 7 days otherwise).
 * Same probability the mint would have stored (physical under v2, else options, else the price).
 */
export function selectRuleDowngradeShadow(candidates, rows, config) {
  const slug = SHADOW_TOOL_SLUG[String(config?.commodity ?? '').toLowerCase()];
  if (!slug) return [];
  const byStrike = new Map(rows.map((r) => [String(r.strike), r]));
  const out = [];
  for (const c of candidates) {
    const r = byStrike.get(String(c.strike));
    if (!r || r.quality_flag != null || r.entry_floor != null) continue;
    const yes = Number(r.kalshi_yes);
    if (!Number.isFinite(yes) || yes <= 0 || yes >= 1) continue;
    const side = c.direction === 'BUY NO' ? 'NO' : 'YES';
    const cost = side === 'YES' ? yes : 1 - yes;
    if (cost < ENTRY_COST_FLOOR) continue;
    const horizonMs = (slug === 'bitcoin-edge' ? 1 : 7) * 86_400_000;
    const closeMs = Date.parse(r.event_close_at ?? '');
    if (Number.isFinite(closeMs) && closeMs - Date.parse(r.snapshot_at) > horizonMs) continue;
    const prob = String(r.model_version ?? '').startsWith('v2_physical') && r.prob_physical != null ? r.prob_physical : (r.options_prob ?? yes);
    const day = String(r.snapshot_at).slice(0, 10);
    out.push({
      tool_slug: slug,
      reason: 'rule_downgrade',
      picked_at: r.snapshot_at,
      commodity: String(r.commodity).toLowerCase(),
      event_ticker: r.event_ticker,
      strike: r.strike,
      resolves_at: r.event_close_at,
      predicted_side: side,
      predicted_prob: Math.min(0.999, Math.max(0.001, Number(prob))),
      market_price_at_pick: yes,
      cost: Math.round(cost * 10000) / 10000,
      confidence: 'watch',
      regime_tags: {
        pre_rule_tier: c.tier,
        rules: c.ruleIds,
        edge_pp: r.fused_edge_pp ?? r.edge_pp ?? null,
        minutes_to_close: c.minutesToClose == null ? null : Math.round(c.minutesToClose * 10) / 10,
        model_version: r.model_version ?? null,
        hour_utc: new Date(r.snapshot_at).getUTCHours(),
      },
      event_day_key: `${String(r.commodity).toLowerCase()}:${r.event_ticker}:${day}:rule_downgrade`,
    });
  }
  return out;
}

/** Pure. Candidates from the side gate + the final rows → shadow rows, best NO net first. */
export function selectNoSideShadow(candidates, rows, o = NO_SIDE_SHADOW) {
  const byStrike = new Map(rows.map((r) => [r.strike, r]));
  const out = [];
  for (const c of candidates) {
    const r = byStrike.get(c.strike);
    if (!r || r.direction !== 'PASS' || r.quality_flag != null) continue;
    if (r.pass_reason !== 'no_side_disabled' && r.pass_reason !== 'no_net_below_floor') continue;
    const yes = Number(r.kalshi_yes);
    if (!Number.isFinite(yes) || yes <= 0 || yes >= 1) continue;
    const cost = 1 - yes;
    if (cost < o.minCost) continue;
    if (!(c.noNet >= o.minNetEdge) || !(-c.gross >= o.minGrossEdge)) continue;
    if (!(c.minutesToClose >= o.minMinutesToClose)) continue;
    const day = String(r.snapshot_at).slice(0, 10);
    out.push({
      tool_slug: 'bitcoin-edge',
      reason: 'no_side',
      picked_at: r.snapshot_at,
      commodity: r.commodity,
      event_ticker: r.event_ticker,
      strike: r.strike,
      resolves_at: r.event_close_at,
      predicted_side: 'NO',
      predicted_prob: c.chosenProb != null ? Math.min(0.999, Math.max(0.001, c.chosenProb)) : null,
      market_price_at_pick: yes,                 // the YES price, as tool_picks stores it
      cost: Math.round(cost * 10000) / 10000,    // same basis as the mint: 1 − kalshi_yes
      confidence: 'watch',
      regime_tags: {
        no_net_pp: Math.round(c.noNet * 10000) / 10000,
        gross_edge_pp: Math.round(c.gross * 10000) / 10000,
        clears_no_floor: c.noNet >= o.noFloor,
        no_ask: c.yesBid != null ? Math.round((1 - c.yesBid) * 10000) / 10000 : null,
        minutes_to_close: Math.round(c.minutesToClose * 10) / 10,
        model_version: r.model_version ?? null,
        calibration_governs: c.calibrationGoverns === true,
        pass_reason: r.pass_reason,
        hour_utc: new Date(r.snapshot_at).getUTCHours(),
      },
      // Suffixed so it can never collide with an entry_floor / metals_pair row
      // on the same event-day under unique (tool_slug, event_day_key).
      event_day_key: `${String(r.commodity).toLowerCase()}:${r.event_ticker}:${day}:no_side`,
    });
  }
  out.sort((a, b) => b.regime_tags.no_net_pp - a.regime_tags.no_net_pp);
  return out;
}

/**
 * Stamp max_entry_cents / min_entry_cents on BUY rows, in place (max-entry.js).
 * The probability is the one that drove the row's direction: calibrated when the
 * map governs, physical under V2, risk-neutral otherwise — the chosenProb rule.
 * Keys are ADDED only on BUY rows, so a PASS row's shape is unchanged.
 */
export function stampEntryRange(rows, config) {
  for (const r of rows) {
    if (r.direction !== 'BUY YES' && r.direction !== 'BUY NO') continue;
    const range = commodityEntryRange(config, {
      side: r.direction === 'BUY YES' ? 'YES' : 'NO',
      probYes: decidingProb(r, config),
      feeFraction,
    });
    if (!range) continue;
    r.max_entry_cents = range.maxCents;
    r.min_entry_cents = range.minCents;
  }
  return rows;
}

/**
 * Demote sub-floor BUY rows to a non-play WATCH, in place. Exported for the test.
 * Cost is the price of the side taken: YES = kalshi_yes, NO = 1 - kalshi_yes.
 */
export function applyEntryFloor(rows, floor = ENTRY_COST_FLOOR) {
  for (const r of rows) {
    if (r.direction !== 'BUY YES' && r.direction !== 'BUY NO') continue;
    if (r.kalshi_yes == null || !Number.isFinite(Number(r.kalshi_yes))) continue;
    const yes = Number(r.kalshi_yes);
    const cost = r.direction === 'BUY YES' ? yes : 1 - yes;
    if (cost >= floor) continue;
    r.entry_floor = {
      cost: Math.round(cost * 10000) / 10000,
      direction: r.direction,
      confidence: r.confidence ?? null,
      fused_confidence: r.fused_confidence ?? null,
    };
    r.direction = 'PASS';
    r.confidence = 'watch';
    r.fused_confidence = 'NO_EDGE';
    r.pass_reason = 'entry_floor';
    r.rationale =
      (r.rationale ?? '') +
      ` (costs ${Math.round(cost * 100)}c - under the ${Math.round(floor * 100)}c entry floor, shown not played)`;
  }
  return rows;
}
