import 'dotenv/config';
import http from 'node:http';

import { initSentry, Sentry } from './observability/sentry.js';
import {
  snapshot,
  registerFeed,
  markFeedRequired,
  recordTick,
  setFeedStatus,
  evaluateLiveness,
  recordGuardRejection,
  missingInputAlarmDue,
  noEventAlarmDue,
} from './observability/health.js';
import { startDbHeartbeat } from './observability/db-heartbeat.js';
import { startKalshi, stopKalshi } from './feeds/kalshi.js';
import { startPyth, stopAllPyth, hasPythFeed, refreshWtiContracts, WTI_FRONT_MONTH_SYMBOL, pythConfidenceRejects } from './feeds/pyth.js';
import { WTI_PROXY_SYMBOL } from './feeds/wti-proxy.js';
import { startBrtiSpot, stopBrtiSpot, BRTI_SOURCE_TAG } from './feeds/brti-spot.js';
import { startCoinbaseWs } from './feeds/coinbase-ws.js';
import { startKalshiBtc15m, getBook1sHealth, startMetals15mCapture, getMetals15mCaptureHealth } from './feeds/kalshi-btc15m.js';
import { startWtiReleaseRecorder } from './feeds/kalshi-wti15m-release.js';
import { startPolymarketUsUpdown, getPolymarketUsUpdownHealth } from './feeds/polymarket-us-updown.js';
import { startPolymarketUsHorizonDetector } from './feeds/polymarket-us-horizon-detector.js';
import { startCfBenchmarks, stopCfBenchmarks, isCfArmed, cfHealth, CF_SOURCE_TAG } from './feeds/cfbenchmarks.js';
// isOptionsMarketOpen still lives in massive.js (pure utility, no provider
// coupling). Lifecycle goes through the options-provider abstraction so the
// chain source can swap via OPTIONS_PROVIDER env without engine changes.
import { isOptionsMarketOpen, isOptionsSettleClose } from './feeds/massive.js';
import {
  startOptionsFeed,
  stopAllOptionsFeeds,
  requiredFeedName,
  OPTIONS_PROVIDER,
} from './feeds/options-provider.js';
import { startYahooOil, stopYahooOil } from './feeds/yahoo-oil.js';
import { computeSnapshot, discoverEvent, getLastInputSkip } from './engine/commodity-base.js';
import { listAllCommodities, listEnabledCommodities, afterHoursWakeMs } from './engine/commodities.js';
import { startFlowAlerts } from './engine/flow-alerts.js';
import { refreshCalibrationMaps, calibrationStatus } from './engine/calibration.js';
import { refreshEngineRules, engineRulesStatus } from './engine/engine-rules.js';
import { startLiqOddsFeeds, startLiqOddsCalibrationRefresh, handleLiqOdds, liqOddsStatus } from './engine/liq-odds-service.js';
import { startLiqOddsSampler } from './engine/liq-odds-sampler.js';
import { applyOilMintGuard } from './engine/mint-guard.js';
import { EXPIRATION_BURST_WINDOW_MS, BTC_STRIKE_COUNT_WARN } from './engine/thresholds.js';
import {
  upsertCommodityEdgeRows,
  insertNoSideShadow,
  insertCommodityEdgeIntraday,
  insertOptionsChainSnapshot,
  upsertGammaSnapshot,
  filterAlreadyPostedKeys,
  recordPostedAlerts,
  recordFeedPerformance,
  fetchMintedPickForEvent,
  tagMintedPick,
  fetchRecentMoverPosts,
} from './delivery/supabase.js';
import { postCommodityAlert, postMoversAlert, postBotLog } from './delivery/discord.js';
import { publishCommodityEdgeAlert } from './delivery/alert-feed.js';
import {
  commodityAlertKey,
  publishedTierFor,
  pickAlertKey,
  findPickRow,
  topEdgeFromPick,
  tierFromPick,
} from './delivery/alert-key.js';
import { revalidateCommodityEdge } from './delivery/revalidate.js';
import { findActiveRollover as findOilRollover } from './engine/wti-rollover.js';
import { fetchKalshiCandidates, fetchKalshiEventTitle } from './feeds/movers.js';
import {
  applyFilters as applyMoverFilters,
  collapseByEvent,
  applyRepostRule,
  selectMoverLines,
  moverLineText,
  moverPageUrl,
  eventKeyOf,
  alertKey as moverAlertKey,
  moverTier,
} from './engine/movers.js';
import { nextEtSlot } from './lib/et-time.js';
import {
  bootstrapMacro,
  stopMacro,
  runMacroSnapshotOnce,
  getMacroState,
} from './engine/macro.js';
import {
  bootstrapPolymarketSnapshot,
  stopPolymarketSnapshot,
  runPolymarketSnapshotOnce,
  getPolymarketSnapshotState,
} from './engine/polymarket-snapshot.js';
import {
  bootstrapPolymarketUsSnapshot,
  stopPolymarketUsSnapshot,
  getPolymarketUsSnapshotState,
} from './engine/polymarket-us-snapshot.js';
import {
  bootstrapMetals15m,
  stopMetals15m,
  getMetals15mState, METALS_15M_SYMBOLS } from './engine/metals-15m.js';
import {
  bootstrapFifteenMinBoard,
  stopFifteenMinBoard,
  getFifteenMinBoardState,
} from './engine/fifteen-min-board.js';
import {
  bootstrapCrypto15m,
  stopCrypto15m,
  getCrypto15mState,
} from './engine/crypto-15m.js';
import {
  bootstrapGasSnapshot,
  stopGasSnapshot,
  runGasSnapshotOnce,
  getGasSnapshotState,
} from './engine/gas-snapshot.js';
import {
  bootstrapWcSnapshot,
  stopWcSnapshot,
  runWcSnapshotOnce,
  getWcSnapshotState,
  getWcEspnGames,
  getWcMispricingsState,
  getWcPayloadsState,
  runWcPayloadsOnce,
} from './engine/wc-snapshot.js';
import { runWcMispricingsOnce } from './engine/wc-mispricings.js';
import { bufferStats, sigmaAtInterval } from './engine/short-horizon-vol.js';
import {

  bootstrapPairDiscover,
  stopPairDiscover,
  runPairDiscoverOnce,
  getPairDiscoverState,
} from './engine/pair-discover.js';

// ── Intraday-history decimation ──────────────────────────────────────────────
// commodity_edge_intraday is a 5-minute price-path table (silver/gold/oil all
// snapshot at SNAPSHOT_INTERVAL_MARKET_MS = 5 min). Bitcoin ticks at 15s, so
// writing it every tick is 20x the row rate — ~207,000 rows/day against a whole
// table of 58k, which is why bitcoin was excluded outright rather than banded.
//
// `intradayMinIntervalMs` lets a fast commodity join the table at the table's
// own resolution instead of its engine's. Two reasons that matters beyond size:
// the lead-lag study steps forward with lead(kalshi_yes, 6) to mean 30 minutes,
// so a commodity sampled 20x denser silently redefines that step; and the 7-day
// (now 30-day) prune is shared, so one firehose commodity evicts the others.
//
// In-process memory on purpose: a Fly restart costs one extra snapshot, and the
// insert is idempotent on (commodity, snapshot_at, event_ticker, strike) anyway.
// A commodity with no intradayMinIntervalMs is unthrottled — silver/gold/oil are
// already at the target cadence, so nothing changes for them.
const LAST_INTRADAY_WRITE_MS = new Map();

// ── Options-chain capture throttle ───────────────────────────────────────────
// Same reasoning as the intraday decimation above: bitcoin ticks at 15s and the
// chain is ~50-80 contracts, so writing every tick would be ~250k rows/day for
// no extra information — the chain simply does not move that fast, and open
// interest only updates end-of-day. One capture per CHAIN_CAPTURE_INTERVAL_MS
// per commodity lands it at the same 5-minute resolution as
// commodity_edge_intraday, which is what any join between the two will want.
const CHAIN_CAPTURE_INTERVAL_MS = 5 * 60 * 1000;
const LAST_CHAIN_CAPTURE_MS = new Map();

function chainCaptureDue(commodity) {
  const last = LAST_CHAIN_CAPTURE_MS.get(commodity);
  return last == null || Date.now() - last >= CHAIN_CAPTURE_INTERVAL_MS;
}

function intradayDue(config, afterHours = false) {
  // After hours keeps its own clock and interval (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1 step 8).
  const minMs = afterHours ? config.afterHours?.intradayMinIntervalMs : config.intradayMinIntervalMs;
  if (!minMs) return true;
  const last = LAST_INTRADAY_WRITE_MS.get(afterHours ? `${config.commodity}:after_hours` : config.commodity);
  return last == null || Date.now() - last >= minMs;
}

/**
 * Is the engine's current event one the after-hours price-action read prices? Only with the bitcoin
 * `afterHours.enabled` flag on, and only for an hourly settle outside the options session (site handoff
 * OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1). False for every other commodity and whenever the flag is off.
 */
function isAfterHoursEvent(config, ev) {
  if (config.afterHours?.enabled !== true || !ev?.closeTime) return false;
  return !isOptionsSettleClose(new Date(ev.closeTime).getTime());
}

// --- boot assertion (F8) ---
//
// Fail LOUDLY at boot instead of running mute. postToChannel() soft-returns on
// a missing DISCORD_BOT_TOKEN and every caller swallows the promise, which is
// how a 3.5-week silent alert outage stayed invisible. If a required secret is
// absent the right behaviour is exit(1) so Fly restart-loops and the crash is
// on the dashboard, not a quiet no-op.
//
// ⚠️ Redaction hazard: `vercel env pull` (and similar tooling) writes the
// literal string "[SENSITIVE]" for redacted secrets. That is eleven characters
// of garbage that passes a truthiness check, so it must FAIL this assertion too.
const REQUIRED_BOOT_ENV = ['DISCORD_BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
{
  const bad = REQUIRED_BOOT_ENV.filter((name) => {
    const v = process.env[name];
    return !v || v.trim() === '' || v.trim() === '[SENSITIVE]';
  });
  if (bad.length) {
    console.error(
      `[boot] FATAL: required env missing, empty, or redacted ("[SENSITIVE]"): ${bad.join(', ')} — ` +
        'refusing to start mute. Set the secret(s) (fly secrets set ...) and redeploy.',
    );
    process.exit(1);
  }
}

initSentry();

const PORT = Number(process.env.PORT || 8080);
const ENGINE_ENV = process.env.ENGINE_ENV || 'dev';

// --- engine state ---
//
// Each enabled commodity gets its own EngineState row. Errors stay scoped to
// the failing engine — one bad Kalshi event fetch on copper doesn't kill the
// silver loop. ETF chains, Pyth feeds, and Kalshi events are independent.

class EngineState {
  constructor(config) {
    this.config = config;
    this.currentEvent = null;
    this.expirationDateRef = { value: null };
    this.snapshotTimer = null;
    this.eventRefreshTimer = null;
    this.lastSnapshotMeta = null;
    this.lastSnapshotErrAt = null;
    this.snapshotCount = 0;
  }
}

const engines = new Map();
let stopRequested = false;

const enabledCommodities = listEnabledCommodities();
for (const config of enabledCommodities) {
  engines.set(config.commodity, new EngineState(config));
  // Data feeds gate readiness — if Massive stops responding or Pyth Hermes
  // goes down, /health returns 503. The engine markers below are descriptive
  // only; they tick once per snapshot (~5min during market hours) which is
  // looser than the 90s liveness window and would false-page if required.
  //
  // Massive moved to a 15min poll cadence on the delayed tier (May 5 2026),
  // so we override the stale threshold to 17min — anything tighter would
  // false-page between every poll. Pyth still polls at ~10s and is fine on
  // the global 90s/300s thresholds. Yahoo (oil) polls at 15min like Massive
  // and gets the same 17min override.
  // Chain always comes from the active options provider. Databento polls at
  // 5s during market hours via the sidecar; OPRA is dark off-hours, the
  // sidecar's book doesn't move, and the engine deliberately pauses writes
  // (commodities.js → pauseSnapshotsOffHours), so we drop the feed from the
  // readiness gate off-hours rather than false-paging on an intentionally
  // idle source. Massive's 15min delayed poll runs 24/5, so it keeps a 17min
  // override across both windows.
  const chainStaleOpts = OPTIONS_PROVIDER === 'databento'
    ? { maxStaleMs: 60 * 1000, requiredOffHours: false }
    : { maxStaleMs: 17 * 60 * 1000 };
  markFeedRequired(requiredFeedName(config.underlyingEtf), chainStaleOpts);

  if (config.useYahooSpot) {
    // Oil hybrid: Yahoo spot (CL=F / CLM26.NYM) + provider chain. The 15min
    // Yahoo poll cadence gets a 17min stale window. No Pyth feed for oil.
    //
    // ⛔ Do NOT move the daily/weekly oil engine's LEVEL onto the perp that
    // feeds KXWTI15M (feeds/wti-proxy.js). KXWTI/KXWTIW settle on the ICE daily
    // settlement of a NAMED contract month, and the perp rolls on its own
    // schedule: measured at the 14:30 ET settle, 2026-09-11 → 09-25 (11 settles),
    // the Yahoo named-contract read missed Kalshi's expiration_value by a mean
    // 0.07 (max 0.17); the perp by a mean 1.65 (max 5.17 — it sat on November
    // while Kalshi settled October through 09-16). The 15-min product survives
    // this only because it re-anchors to its own settlement prints every window.
    // Since 2026-11-09 (U1) the proxy supplies only the MOVE since the Yahoo
    // print — spot = yahoo(t_q) + proxy_raw(now) − proxy_raw(t_q) — so the level
    // above still comes from the named contract (commodity-base.js bridgeOilSpot).
    // Off-hours it polls hourly (yahoo-oil.js nextPollDelayMs), so the gate
    // widens to 62min then — still catches a Yahoo that has died overnight.
    markFeedRequired('yahoo_cl_f_spot', { maxStaleMs: 17 * 60 * 1000, offHoursMaxStaleMs: 62 * 60 * 1000 });
  } else if (config.useBrtiSpot) {
    // Bitcoin: BRTI constituent basket, 10s poll. 5min stale window matches
    // config.maxSpotAgeMs — the engine's own spot-age gate — so the readiness
    // gate and the per-snapshot gate agree on what "dead" means instead of one
    // passing while the other demotes.
    markFeedRequired(BRTI_SOURCE_TAG, { maxStaleMs: 5 * 60 * 1000 });
    // The CF Benchmarks index feed is registered but NOT required by default.
    // ⛔ CF_REQUIRED stays 0 for the first week on purpose: the basket keeps
    // readiness green while we learn this socket's reconnect behaviour, and a new
    // feed that can 503 the whole app on day one is how a improvement becomes an
    // outage. Flip to 1 only once /health shows a week of clean cf_brti ticks.
    // With CF_INDEX_IDS unset the feed is disarmed and this is a no-op either way.
    registerFeed(CF_SOURCE_TAG);
    if (isCfArmed() && process.env.CF_REQUIRED === '1') {
      markFeedRequired(CF_SOURCE_TAG, { maxStaleMs: 60 * 1000 });
    }
  } else {
    markFeedRequired(`pyth_${config.pythSymbol.replace(/[/]/g, '_').toLowerCase()}`);
  }
  registerFeed(`${config.commodity}_engine`);
  // ⛔ TWO FEEDS, ON PURPOSE — this is the 2026-09-04..08 gold/silver outage.
  //
  //   <commodity>_engine       age = last SUCCESSFUL WRITE. A data signal.
  //   <commodity>_engine_loop  age = last LOOP ITERATION. A liveness signal.
  //
  // Only the loop feed is required, and that split is the whole point. Gold and
  // silver sat for four days pointed at a retired Kalshi ticker: no open event,
  // so runSnapshotOnceInner warned and returned before recordTick, the write feed
  // simply stopped aging forward with `lastError: null`, and /health reported
  // `status: ok` throughout because neither engine was required at all.
  //
  // Making the WRITE feed required instead would not work: these engines write on
  // a 5-min interval but only when there is something to price, and gold/silver
  // were observed writing once a day even while healthy. Any threshold loose
  // enough not to page on that is far too loose to catch a four-day death. The
  // loop, by contrast, ticks every SNAPSHOT_INTERVAL_MARKET_MS by construction —
  // so it is the thing that can be gated tightly and honestly.
  //
  // requiredOffHours mirrors the engine's own pause flag rather than restating
  // it: an engine that deliberately stops off-hours must not page for stopping.
  markFeedRequired(`${config.commodity}_engine_loop`, {
    maxStaleMs: Math.max(config.snapshotIntervalMarketMs * 4, 20 * 60 * 1000),
    // B1 step 9: with the after-hours read on, bitcoin's loop runs off-hours too, so it is watched off-hours
    // (20-minute stale limit). Flag off: exactly as before.
    requiredOffHours: !config.pauseSnapshotsOffHours || config.afterHours?.enabled === true,
    ...(config.afterHours?.enabled === true ? { offHoursMaxStaleMs: 20 * 60 * 1000 } : {}),
  });
}
// N5b: the series each engine prices, so a Kalshi roll is visible on day one.
console.log(`[boot] series: ${enabledCommodities.map((c) => `${c.commodity}=${c.seriesTicker}`).join(' ')}`);
markFeedRequired('kalshi');
registerFeed('movers_engine');

// Movers cadence (DISCORD_CLEANUP_AUTOPILOT_2026-10-25 F3): twice a day at
// 10:00 and 18:00 ET — was every 4h plus one run on every boot/deploy.
// Override with MOVERS_ET_HOURS="10,18". Manual: GET /dev/movers?test=true.
const MOVERS_ET_HOURS = String(process.env.MOVERS_ET_HOURS || '10,18')
  .split(',')
  .map((h) => Number(h.trim()))
  .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);
const moversState = {
  scans: 0,
  candidates: 0,
  posted: 0,
  suppressed: 0,
  lastRunAt: null,
  lastErrorAt: null,
  scanTimer: null,
};


// alertOnPickOnly: post the pick the mint trigger graded for this event-hour.
// Reads tool_picks AFTER upsertCommodityEdgeRows so this pass's mint is visible.
// 24h window on a per-pick key — one pick per event, so it only guards retries.
async function postMintedPick(config, snap) {
  const c = config.commodity;
  try {
    const pick = await fetchMintedPickForEvent(`${c}-edge`, c, snap.meta.eventTicker);
    if (!pick) return;
    const key = pickAlertKey(c, pick.pick_id);
    const already = await filterAlreadyPostedKeys([key], { hoursWindow: 24 });
    if (already.has(key)) return;
    const row = findPickRow(snap.rows, pick);
    let topEdge = row ?? topEdgeFromPick(pick);
    // The alert carries the PICK's range (stamped at mint), not this tick's.
    if (topEdge && pick.max_entry_cents != null) {
      topEdge = { ...topEdge, max_entry_cents: pick.max_entry_cents, min_entry_cents: pick.min_entry_cents ?? null };
    }
    if (!topEdge) {
      console.warn(`[${c}] pick ${pick.pick_id} has no strike — alert skipped`);
      return;
    }
    // Loop v2 register: the rules that touched this strike ride on the pick
    // (regime_tags.rules / hot_pot). Written once; a hot pot also changes the alert.
    const tags = row ? snap.ruleTags?.[String(row.strike)] ?? null : null;
    if (tags) await tagMintedPick(pick, tags);
    const hotPot = tags?.hot_pot ?? pick.regime_tags?.hot_pot ?? null;
    const topTier = row?.fused_confidence && row.fused_confidence !== 'NO_EDGE'
      ? row.fused_confidence
      : tierFromPick(pick);
    const metaForPick = { ...snap.meta, topEdge, topTier, hotPot };
    const sent = await postCommodityAlert(metaForPick);
    if (!sent) return;
    console.log(`[${c}] discord posted pick ${pick.pick_id} ${topTier} $${topEdge.strike.toFixed(2)}`);
    await recordPostedAlerts([
      {
        alert_key: key,
        title: `${c} ${topEdge.direction} $${topEdge.strike.toFixed(2)} ${topTier}`.slice(0, 200),
        alert_type: 'commodity_edge',
        platform: 'kalshi',
        posted_at: new Date().toISOString(),
      },
    ]);
    await publishCommodityEdgeAlert(metaForPick, key);
  } catch (err) {
    console.error(`[${c}] pick alert failed`, err?.message || err);
    Sentry.captureException(err);
  }
}

function expirationDateFromCloseTime(closeIso) {
  return new Date(closeIso).toISOString().slice(0, 10);
}

async function refreshEvent(state) {
  const { config } = state;
  try {
    const ev = await discoverEvent(config);
    if (!ev) {
      // Defensive: if discoverEvent returned null but we already have a
      // currentEvent that hasn't expired yet, keep it. discoverEvent can
      // legitimately fail transiently (Kalshi API hiccup, catalog rollover
      // window where the just-closed event drops out before the next
      // listing opens, bitcoin's eventFilter rejecting every visible
      // candidate around hour boundaries). Snapshots can keep firing
      // against the prior event until it actually expires; the next call
      // to refreshEvent or runSnapshotOnce-driven retry will pick up the
      // real next event when one becomes available.
      const prior = state.currentEvent;
      const priorClose = prior ? new Date(prior.closeTime).getTime() : 0;
      if (prior && priorClose > Date.now()) {
        console.warn(
          `[${config.commodity}] no open ${config.seriesTicker} candidate — keeping prior ${prior.eventTicker} (closes ${prior.closeTime})`,
        );
        return;
      }
      console.warn(`[${config.commodity}] no open ${config.seriesTicker} event — likely weekend; will retry`);
      state.currentEvent = null;
      return;
    }
    const newExpiration = expirationDateFromCloseTime(ev.closeTime);
    if (!state.currentEvent || state.currentEvent.eventTicker !== ev.eventTicker) {
      console.log(`[${config.commodity}] event → ${ev.eventTicker} closes ${ev.closeTime} (${ev.markets.length} strikes)`);
    }
    state.currentEvent = ev;
    state.expirationDateRef.value = newExpiration;
  } catch (err) {
    console.error(`[${config.commodity}] event refresh failed`, err?.message || err);
    Sentry.captureException(err);
  }
}

async function runSnapshotOnce(state) {
  const { config } = state;
  // Skip-if-running guard (2026-06-10 BITCOIN_EDGE_STRIKE_BAND handoff pre-check
  // a). The scheduler already chains the next pass only after this one resolves,
  // so the timer can't overlap; this is belt-and-suspenders against any other
  // caller (bootstrap first-fire, a future on-demand trigger) re-entering while
  // a 15s-cadence bitcoin pass is mid-flight. A pass that runs longer than the
  // interval just stretches the effective cadence instead of stacking.
  if (state.snapshotInFlight) {
    console.warn(`[${config.commodity}] snapshot already in flight — skipping this tick`);
    return;
  }
  state.snapshotInFlight = true;
  try {
    await runSnapshotOnceInner(state);
  } finally {
    state.snapshotInFlight = false;
    // The liveness heartbeat — in `finally`, so it records whether the pass
    // wrote, skipped for want of a market, or threw. This is the feed that is
    // markFeedRequired; <commodity>_engine stays a pure data signal. Ticking it
    // here and nowhere else is what makes "the loop is running but producing
    // nothing" a state /health can actually show.
    recordTick(`${state.config.commodity}_engine_loop`);
  }
}

async function runSnapshotOnceInner(state) {
  const { config } = state;
  // On-demand event refresh. The 30-min setInterval is too coarse for
  // commodities with frequently-rotating events (bitcoin's hourly KXBTCD).
  // If currentEvent is missing or already past its close time, try one
  // synchronous refresh before giving up on this snapshot — this collapses
  // the recovery window from 30 min to one snapshot interval.
  const closeMs = state.currentEvent
    ? new Date(state.currentEvent.closeTime).getTime()
    : 0;
  if (!state.currentEvent || closeMs <= Date.now()) {
    await refreshEvent(state);
  }
  if (!state.currentEvent) {
    // ⛔ SAY WHY. This branch ran ~1,150 times across four days for gold and
    // silver (Kalshi had retired KXGOLDW/KXSILVERW) and left NO trace on
    // /health: a console.warn is not an error, so `lastError` stayed null and
    // "alive with no market" was indistinguishable from "process dead". The
    // reason is the whole diagnosis — surface it.
    console.warn(`[${config.commodity}] no event — skipping snapshot`);
    setFeedStatus(`${config.commodity}_engine`, {
      connected: false,
      lastError: `no open ${config.seriesTicker} event — nothing to price (series retired or rolled?)`,
    });
    // ⛔ N5: the _engine_loop feed keeps ticking through this branch (its recordTick is in
    // runSnapshotOnce's `finally`), so the required-feed watch never sees it. This is the alarm.
    const nowMs = Date.now();
    if (noEventAlarmDue(state, { nowMs, marketOpen: isOptionsMarketOpen() })) {
      recordGuardRejection(
        config.commodity,
        'no_open_event',
        { seriesTicker: config.seriesTicker, dark_min: Math.round((nowMs - state.noEventSince) / 60000), hint: 'series retired or rolled?' },
        { kind: 'missing_input' },
      ).catch(() => {});
    }
    return;
  }
  state.noEventSince = null;
  // After hours (B1): an after-hours event is priced by the price-action read; an OPTIONS event is never priced
  // while the options market is closed (the scheduler only wakes off-hours for after-hours events, so this is the
  // belt behind that braces).
  const afterHours = isAfterHoursEvent(config, state.currentEvent);
  if (config.afterHours?.enabled === true && !afterHours && !isOptionsMarketOpen()) return;
  try {
    const snap = await computeSnapshot(config, state.currentEvent, { afterHours });
    if (!snap) {
      // commodity-base logs the specific reason (missing pyth, missing chain,
      // etc.) — but only to stdout, where nothing watches it. Mirror it onto
      // the feed for the same reason as the no-event branch above.
      const ticker = state.currentEvent.eventTicker || config.seriesTicker;
      const missing = getLastInputSkip(config.commodity);
      setFeedStatus(`${config.commodity}_engine`, {
        connected: false,
        lastError: missing
          ? `no input: ${missing.reason} for ${ticker} — ${JSON.stringify(missing.detail).slice(0, 160)}`
          : `computeSnapshot returned nothing for ${ticker} — see logs for the gate that refused`,
      });
      // ⛔ P0-B (ENGINE_OUTAGE_ALARMS_AND_OPEN_FIXES_2026-11-03): this exit was
      // silent for 49 h while the Databento sidecar was dead. A missing input in
      // market hours now raises the same alarm a guard rejection does (Discord
      // #bot-logs + data_health unhealthy), after a 10-min grace, 5-min cooldown.
      if (missing) {
        const nowMs = Date.now();
        state.inputMissingSince ??= nowMs;
        if (missingInputAlarmDue({ sinceMs: state.inputMissingSince, nowMs, marketOpen: isOptionsMarketOpen() })) {
          recordGuardRejection(
            config.commodity,
            missing.reason,
            { ...missing.detail, event: ticker, dark_min: Math.round((nowMs - state.inputMissingSince) / 60000) },
            { kind: 'missing_input' },
          ).catch(() => {});
        }
      } else {
        state.inputMissingSince = null;
      }
      return;
    }
    state.inputMissingSince = null;
    state.snapshotCount += 1;
    state.lastSnapshotMeta = snap.meta;
    // Clear the reason on success, or a one-off skip would look permanent.
    setFeedStatus(`${config.commodity}_engine`, { connected: true, lastError: null });
    recordTick(`${config.commodity}_engine`);

    // Strike-count sanity (2026-06-10 BITCOIN_EDGE_STRIKE_BAND handoff). A banded
    // bitcoin snapshot runs ~75–90 strikes; > BTC_STRIKE_COUNT_WARN means the
    // band filter regressed (or spot went null and the filter no-op'd) and we're
    // back to writing the full dead ladder. Warn to #bot-logs, throttled to one
    // post per 30 min so a persistent regression doesn't spam at 15s cadence.
    if (
      config.strikeBandPct != null &&
      snap.meta.strikeCount != null &&
      snap.meta.strikeCount > BTC_STRIKE_COUNT_WARN
    ) {
      const nowMs = Date.now();
      if (!state.lastStrikeWarnMs || nowMs - state.lastStrikeWarnMs > 30 * 60 * 1000) {
        state.lastStrikeWarnMs = nowMs;
        const msg =
          `⚠️ [${config.commodity}] snapshot wrote ${snap.meta.strikeCount} strikes ` +
          `(> ${BTC_STRIKE_COUNT_WARN} ceiling) — strike band may have regressed; ` +
          `spot=$${snap.meta.spotPrice?.toFixed?.(0) ?? '?'}`;
        console.warn(msg);
        postBotLog(msg).catch(() => {});
      }
    }

    // Oil mint timing (OIL_EDGE_DEEP_DIVE_2026-11-09 U3; mechanism engine/mint-guard.js).
    // The mint is the DB trigger on commodity_edge_signals, so the only way to say
    // "no oil pick before 10:00 ET / on a > 60 s spot" is to upsert no BUY row then.
    // Rows become PASS (fused_no_edge) in place; every other commodity is untouched.
    const mintGuard = applyOilMintGuard(config, snap);
    if (mintGuard.blocked) {
      console.log(`[${config.commodity}] mint guard: ${mintGuard.blocked} — ${mintGuard.demoted} BUY row(s) held as PASS`);
    }

    // ⛔ INSIDE THE NEAR-EXPIRY WINDOW, DO NOT UPSERT THE PRIMARY TABLE.
    //
    // commodity_edge_signals upserts on (commodity, snapshot_date, event_ticker,
    // strike) — one row per strike per event, last write wins. The engine
    // rewrites the same strikes all hour, so a strike's FINAL write almost
    // always lands inside the guard window. Writing a near_expiry row there
    // overwrites the good mid-life row, and the board's `quality_flag IS NULL`
    // filter then drops that strike PERMANENTLY — not for the 120s the guard was
    // written for.
    //
    // Measured 2026-09-09 on KXBTCD-26SEP0916: 58 rows near_expiry at 0-17s to
    // close, 1 clean row left, and /api/tools/bitcoin-edge down to a single edge.
    // Skipping the write instead leaves the last non-degenerate state on the
    // board, which is what the guard was for. The T -> 0 rows are still captured
    // by commodity_edge_intraday below, which is the only record of them.
    let count = 0;
    let tag = 'skipped_near_expiry';
    if (snap.meta.nearExpiry) {
      console.log(
        `[${config.commodity}] ${snap.meta.secondsToClose}s to close — primary upsert SKIPPED so the board keeps its last non-degenerate state (intraday history still written)`,
      );
    } else {
      ({ count, tag } = await upsertCommodityEdgeRows(snap.rows));
    }

    // Off-record NO-side shadow (bitcoin only, config.noSideShadow). Isolated: a
    // refused insert (e.g. the reason CHECK before its migration) must never
    // touch the primary upsert, the mint or Discord. Warn at most every 30 min.
    if (snap.noSideShadow?.length && !snap.meta.nearExpiry) {
      try {
        const { count: nShadow } = await insertNoSideShadow(snap.noSideShadow);
        if (nShadow > 0) console.log(`[${config.commodity}] no-side shadow: +${nShadow} off-record row(s)`);
      } catch (err) {
        const nowMs = Date.now();
        if (!state.lastNoShadowWarnMs || nowMs - state.lastNoShadowWarnMs > 30 * 60 * 1000) {
          state.lastNoShadowWarnMs = nowMs;
          console.warn(`[${config.commodity}] no-side shadow write failed: ${err?.message || err}`);
        }
      }
    }
    // A2 / EDGE_TOOLS U1 (2026-12-18): rows a downgrade rule moved below the mint, graded off the record
    // (reason 'rule_downgrade'). Same isolation as the no-side shadow: a refused insert touches nothing else.
    if (snap.ruleDowngradeShadow?.length) {
      try {
        const { count: nRd } = await insertNoSideShadow(snap.ruleDowngradeShadow);
        if (nRd > 0) console.log(`[${config.commodity}] rule-downgrade shadow: +${nRd} off-record row(s)`);
      } catch (err) {
        const nowMs = Date.now();
        if (!state.lastRdShadowWarnMs || nowMs - state.lastRdShadowWarnMs > 30 * 60 * 1000) {
          state.lastRdShadowWarnMs = nowMs;
          console.warn(`[${config.commodity}] rule-downgrade shadow write failed: ${err?.message || err}`);
        }
      }
    }
    const top = snap.meta.topEdge;
    const topStr = top
      ? `top=${top.direction} $${top.strike.toFixed(2)} ${(top.edge_pp * 100).toFixed(1)}pp ${snap.meta.topTier}`
      : 'top=NO_EDGE';
    console.log(`[${config.commodity}] snapshot: ${count} rows tag=${tag} • ${topStr} • spot=$${snap.meta.spotPrice.toFixed(2)}`);

    // Intraday history (silver/gold/oil): append the banded strike subset.
    // ±intradayBandPct of spot ∪ any strike with a live two-sided book, so
    // actively-quoted wing strikes still get captured. Isolated in try/catch —
    // a history write outage must never block the primary upsert or Discord.
    if (config.intradayHistory === true && intradayDue(config, snap.meta.afterHours === true)) {
      const band = config.intradayBandPct ?? 0.10;
      const spot = snap.meta.spotPrice;
      const banded = snap.rows.filter((r) => {
        const inBand = spot > 0 && Math.abs(r.strike / spot - 1) <= band;
        const liveBook = r.kalshi_yes_bid != null && r.kalshi_yes_ask != null;
        return inBand || liveBook;
      });
      try {
        const { count: hist } = await insertCommodityEdgeIntraday(banded);
        LAST_INTRADAY_WRITE_MS.set(snap.meta.afterHours === true ? `${config.commodity}:after_hours` : config.commodity, Date.now());
        console.log(`[${config.commodity}] intraday history: +${hist} rows (band ±${(band * 100).toFixed(0)}%, ${banded.length}/${snap.rows.length} strikes)`);
      } catch (err) {
        console.warn(`[${config.commodity}] intraday history write failed: ${err?.message || err}`);
      }
    }

    // Options-chain capture (BITCOIN_EDGE_DIRECTIONAL_THESIS_2026-09-09 §5 step 1).
    // Passive recorder: it changes no decision, is read by nothing today, and
    // exists so the directional work has flow history to test against later.
    // Isolated in try/catch and the writer never throws — a capture outage must
    // not be able to touch the primary upsert or Discord.
    if (snap.meta.chainContracts?.length && chainCaptureDue(config.commodity)) {
      try {
        const cap = await insertOptionsChainSnapshot({
          commodity: config.commodity,
          underlying: snap.meta.underlyingEtf,
          snapshotAt: snap.meta.generatedAt,
          contracts: snap.meta.chainContracts,
        });
        LAST_CHAIN_CAPTURE_MS.set(config.commodity, Date.now());
        if (cap.ok) {
          console.log(`[${config.commodity}] chain capture: +${cap.count} contracts (${snap.meta.underlyingEtf})`);
        }
      } catch (err) {
        console.warn(`[${config.commodity}] chain capture failed: ${err?.message || err}`);
      }
    }

    // Dealer-gamma snapshot — UNIQUE (commodity, snapshot_date) makes intraday
    // ticks idempotent (last-write-wins). Failures are logged but never throw,
    // so a gamma write outage cannot block edge upserts or Discord posts.
    if (snap.meta.gamma) {
      const g = snap.meta.gamma;
      // ⛔ NO CONTRIBUTING STRIKES MEANS WE CANNOT COMPUTE DEALER GAMMA — SO DO
      // NOT WRITE A ROW SAYING WE DID.
      //
      // computeDealerGamma weights each strike by open interest and skips any
      // contract with OI null or <= 0. Databento Phase 1 (the cmbp-1 OPRA
      // schema) carries no OI at all, so every contract is skipped, the net is
      // 0, and classify() returns NEUTRAL — indistinguishable from a genuine
      // balanced book. Measured 2026-09-10: 0 rows with OI > 0 across all four
      // commodities in options_chain_snapshots, and bitcoin NEUTRAL on 77 of 78
      // days in commodity_gamma_snapshots.
      //
      // That fabricated NEUTRAL reached four PUBLIC tool pages through
      // GammaBadge. lib/tools/gamma-snapshot.ts already documents the intended
      // contract — "Returns null when no row exists yet (pre-Phase E or
      // empty-OI day). Tool pages should treat null as no regime data — don't
      // render the badge" — and this writer was the reason it never held.
      //
      // A genuine net-zero across contributing strikes is still NEUTRAL and
      // still written. Only "nothing contributed" is withheld.
      //
      // ⚠️ if/else, NOT an early `return` — Discord and the ISR revalidate run
      // below in this same block, and skipping the gamma write must never skip
      // those.
      if (!(g.strikesContributing > 0)) {
        console.warn(
          `[${config.commodity}] gamma: NOT WRITTEN — 0 contributing strikes (no open interest in the chain). ` +
          'Dealer gamma is uncomputable without OI; a NEUTRAL row here would be fabricated. ' +
          'Restore OI (Databento daily statistics schema, or OPTIONS_PROVIDER) to bring this back.',
        );
      } else {
        const gammaResult = await upsertGammaSnapshot({
          commodity: config.commodity,
          etfSpot: snap.meta.etfPrice,
          netDealerGamma: g.netDealerGamma,
          gammaNeutralPrice: g.gammaNeutralPrice,
          gammaEnvironment: g.gammaEnvironment,
          signalModifier: g.signalModifier,
        });
        if (gammaResult.ok) {
          console.log(
            `[${config.commodity}] gamma: ${g.gammaEnvironment} mod=${g.signalModifier} net=${g.netDealerGamma.toExponential(2)} neutral=$${g.gammaNeutralPrice.toFixed(2)} strikes=${g.strikesContributing}`,
          );
        }
      }
    }

    // Discord + revalidate are gated on writer_tag — Massive flipped to
    // real-time on 2026-05-04 and operator set WRITER_TAG=intraday. The
    // `delayed_test` branch is kept for any future bridge-week scenario
    // (paid tier rollback, second underlying still on delayed tier, etc.).
    //
    // Per-config `bypassWriterTag` lets a feed post normally regardless of
    // the global tag — used for oil (Yahoo path, May 9 2026) so it ships
    // alerts while silver/gold remain gated under delayed_test awaiting
    // their replacement real-time source.
    //
    // posted_alerts dedup (Phase 3): the engine fires a snapshot every
    // ~5 minutes during market hours. Without dedup, the same edge would
    // re-post 12×/hour. Cooldown is 6h, keyed by (commodity, tier, direction,
    // strike) — a tier upgrade (MODERATE → STRONG) re-fires (different key);
    // the same tier inside the cooldown does not.
    const tagOk = tag === 'intraday' || tag === 'daily';
    const bypass = config.bypassWriterTag === true;

    // WTI contract-month rollover guard. When Kalshi has rolled to next month
    // but our Yahoo CL=F continuous spot still reads the prior month, the
    // comparator surfaces basis-mismatch artifacts. Suppress Discord + skip
    // revalidate across the window. Vercel page already shows a paused banner
    // (see lib/tools/oil-edge.ts). Delete when Part B (contract-aware spot)
    // ships — handoffs/OIL_EDGE_WTI_ROLLOVER_FIX_2026-05-13.md.
    const oilRollover =
      config.commodity === 'oil' ? findOilRollover(snap.meta.eventCloseAt) : null;

    if (snap.meta.afterHours === true) {
      // B1 decision 7: an after-hours WATCH read is never alerted, never posted as a pick, never revalidated.
      console.log(`[${config.commodity}] after hours: discord, mint post and revalidate skipped (WATCH read)`);
    } else if (top && snap.meta.topTier !== 'NO_EDGE' && oilRollover) {
      console.log(
        `[${config.commodity}] discord+revalidate suppressed — rollover ${oilRollover.fromContract}→${oilRollover.toContract} active`,
      );
    } else if (config.alertOnPickOnly === true) {
      // The alert IS the graded pick (BITCOIN_EDGE_ALERT_IS_THE_PICK_2026-09-22 §5):
      // one post per minted tool_picks row, never the snapshot's largest edge.
      if ((tagOk || bypass) && !snap.meta.nearExpiry) {
        await postMintedPick(config, snap);
      }
    } else if (top && snap.meta.topTier !== 'NO_EDGE' && (tagOk || bypass)) {
      const publishedTier = publishedTierFor(config.commodity, snap.meta.topTier, snap.meta);
      const key = commodityAlertKey(config.commodity, snap.meta.eventTicker, publishedTier, top);
      const suppressed = await filterAlreadyPostedKeys([key], { hoursWindow: 6 });
      if (suppressed.has(key)) {
        console.log(`[${config.commodity}] discord suppressed (6h cooldown) ${snap.meta.topTier}`);
      } else {
        try {
          const sent = await postCommodityAlert(snap.meta);
          if (sent) {
            console.log(`[${config.commodity}] discord posted ${snap.meta.topTier}`);
            await recordPostedAlerts([
              {
                alert_key: key,
                title: `${config.commodity} ${top.direction} $${top.strike.toFixed(2)} ${snap.meta.topTier}`.slice(0, 200),
                alert_type: 'commodity_edge',
                platform: 'kalshi',
                posted_at: new Date().toISOString(),
              },
            ]);
            // Edge Alerts API (PR 1): dual-write the durable feed. Self-isolating
            // (never throws) so a feed outage can't affect the Discord post.
            await publishCommodityEdgeAlert(snap.meta, key);
          }
        } catch (err) {
          console.error(`[${config.commodity}] discord post failed`, err?.message || err);
          Sentry.captureException(err);
        }
      }
    } else if (top && snap.meta.topTier !== 'NO_EDGE') {
      console.log(`[${config.commodity}] would post discord ${snap.meta.topTier} (gated by writer_tag=${tag})`);
    }

    // Revalidate still runs during rollover — the page-side guard
    // (lib/tools/oil-edge.ts findActiveRollover) re-renders with the banner
    // and PASS rows, so a fresh build is desirable, not harmful.
    if ((tagOk || bypass) && snap.meta.afterHours !== true) {
      revalidateCommodityEdge(config.commodity)
        .then((r) => console.log(`[${config.commodity}] revalidate strategy=${r.strategy} ok=${r.ok}`))
        .catch((err) => console.warn(`[${config.commodity}] revalidate threw`, err?.message || err));
    }
  } catch (err) {
    state.lastSnapshotErrAt = new Date().toISOString();
    console.error(`[${config.commodity}] snapshot failed`, err?.message || err);
    Sentry.captureException(err);
  }
}

function isInExpirationWindow(ev) {
  if (!ev?.closeTime) return false;
  const msToClose = new Date(ev.closeTime).getTime() - Date.now();
  return msToClose > 0 && msToClose <= EXPIRATION_BURST_WINDOW_MS;
}

// Off-hours dormant interval for commodities that pause writes overnight. We
// don't need to wake more often than this — the next loop just checks whether
// the market is open yet and either schedules a real snapshot or sleeps again.
const OFF_HOURS_DORMANT_CHECK_MS = 10 * 60 * 1000;

function scheduleSnapshot(state) {
  if (stopRequested) return;
  const { config } = state;
  const marketOpen = isOptionsMarketOpen();
  // The expiration burst only counts while the options market is actually open.
  // KXBTCD (bitcoin) is an hourly 24/7 contract, so its currentEvent is ALWAYS
  // inside the 60-min pre-close window — without this gate every weekend,
  // holiday, and overnight hour reads as `inBurst`, bypasses the
  // pauseSnapshotsOffHours dormancy check below, and fires a 15s-cadence
  // snapshot against a dark/frozen IBIT chain. That is exactly the 2026-06-13
  // (Saturday) incident: bitcoin snapshotting every 15s with no live OPRA feed.
  // No commodity has an honest smile to price against when the market is
  // closed, so the burst must never fire outside an open trading session.
  const inBurst = marketOpen && isInExpirationWindow(state.currentEvent);

  // Hard market-hours gate (2026-06-13): when the options market is closed and
  // we're not in a (now market-gated) burst, NO commodity fires a snapshot —
  // weekends, holidays, and overnight are dead. OPRA is dark, the book hasn't
  // moved, and pricing an edge against a frozen smile produces basis-mismatch
  // artifacts, not real signals. We still tick on a slow timer so the engine
  // resumes cleanly at the next 9:30 AM ET open without waiting for a redeploy.
  //
  // This used to be gated on config.pauseSnapshotsOffHours, but the directive
  // is universal: the bot only trades 10–4 on trading days the market is open.
  // (Every enabled commodity already sets pauseSnapshotsOffHours=true; dropping
  // the condition just makes any future non-pause commodity safe by default.)
  // After hours (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1 step 2): with bitcoin's flag on, the dormant
  // gate's one exception — wake at the after-hours interval. runSnapshotOnceInner refreshes a closed event first and
  // prices only an after-hours one; the expiration burst stays market-hours only. Every other commodity stays dormant.
  const afterHoursDelay = afterHoursWakeMs(config, { inBurst, marketOpen });
  if (afterHoursDelay != null) {
    if (state.lastCadence !== 'after_hours') {
      console.log(`[${config.commodity}] cadence → after_hours (delay=${afterHoursDelay}ms)`);
      state.lastCadence = 'after_hours';
    }
    state.snapshotTimer = setTimeout(async () => {
      await runSnapshotOnce(state);
      scheduleSnapshot(state);
    }, afterHoursDelay);
    return;
  }
  if (!inBurst && !marketOpen) {
    if (state.lastCadence !== 'dormant') {
      console.log(`[${config.commodity}] cadence → dormant (market closed — snapshots paused)`);
      state.lastCadence = 'dormant';
    }
    state.snapshotTimer = setTimeout(() => scheduleSnapshot(state), OFF_HOURS_DORMANT_CHECK_MS);
    return;
  }

  let delay;
  let cadence;
  if (inBurst) {
    delay = config.snapshotIntervalExpirationMs;
    cadence = 'expiration_burst';
  } else if (marketOpen) {
    delay = config.snapshotIntervalMarketMs;
    cadence = 'market';
  } else {
    delay = config.snapshotIntervalOffMs;
    cadence = 'off';
  }
  // Log only on cadence transitions so the Friday burst is visible without
  // 60 lines/min of "still in burst" noise. Acceptance test (handoff #3) reads
  // these transitions to confirm the 60s delay activates pre-close.
  if (state.lastCadence !== cadence) {
    console.log(`[${config.commodity}] cadence → ${cadence} (delay=${delay}ms)`);
    state.lastCadence = cadence;
  }
  state.snapshotTimer = setTimeout(async () => {
    await runSnapshotOnce(state);
    scheduleSnapshot(state);
  }, delay);
}

async function bootstrapEngine(state) {
  await refreshEvent(state);
  // Chain always comes from the options provider. Oil also starts the Yahoo
  // spot poller (CL=F + contract-aware CLM26.NYM); silver/gold get their spot
  // from Pyth via startPyth() in bootstrapAll.
  startOptionsFeed(state);
  if (state.config.useYahooSpot) {
    startYahooOil(state.expirationDateRef);
  }
  // 8s is enough for the sidecar to deliver a populated chain on a warm
  // restart. Yahoo's spot poller is a single v8 chart call and resolves well
  // inside that window too.
  const firstSnapshotDelayMs = 8_000;
  setTimeout(async () => {
    await runSnapshotOnce(state);
    scheduleSnapshot(state);
  }, firstSnapshotDelayMs);
  state.eventRefreshTimer = setInterval(() => refreshEvent(state), 30 * 60 * 1000);
}

// Calibration maps: load once at boot, refresh hourly (§4.2). Fails open —
// refreshCalibrationMaps keeps the previous maps on a read error, and no map
// at all simply means the engine decides on prob_physical as it does today.
const CALIBRATION_REFRESH_MS = 60 * 60 * 1000;
let calibrationTimer = null;

async function bootstrapCalibration() {
  await Promise.all([
    refreshCalibrationMaps().catch((err) => {
      console.error('[calibration] initial load failed', err);
      Sentry.captureException(err);
    }),
    // Loop-engine rules share the cadence. Kill switch is re-read every pass,
    // so flipping consumption_enabled takes effect within the hour with no deploy.
    refreshEngineRules().catch((err) => {
      console.error('[engine-rules] initial load failed', err);
      Sentry.captureException(err);
    }),
  ]);
  calibrationTimer = setInterval(() => {
    refreshCalibrationMaps().catch((err) => {
      console.error('[calibration] refresh failed', err);
      Sentry.captureException(err);
    });
    refreshEngineRules().catch((err) => {
      console.error('[engine-rules] refresh failed', err);
      Sentry.captureException(err);
    });
  }, CALIBRATION_REFRESH_MS);
}

async function bootstrapAll() {
  // Before any snapshot runs, so the first rows of the session already carry
  // calibrated_prob rather than a null that looks like "calibration is off".
  await bootstrapCalibration();

  // Liquidation odds (site PERP_LIQUIDATION_ODDS U1): optional SPY/QQQ/IWM pollers + the calibration cache.
  // Optional feeds — never required, so they cannot page the commodity engines.
  startLiqOddsFeeds();
  startLiqOddsCalibrationRefresh();
  // U5/U6: the 15-min track-record sampler + the paper lane (writes nothing off-session).
  startLiqOddsSampler();

  // Pyth: dedupe symbols across enabled commodities, skip those without a
  // verified feed ID and the Yahoo-sourced ones (oil) since Pyth isn't used
  // for them. The poller logs a warning for unverified IDs and the engine
  // fails open.
  // Pick up any WTI contract listed since deploy, so a roll needs no release.
  await refreshWtiContracts();
  const pythSymbols = Array.from(
    new Set(
      [
        // Weekly commodity engines. Yahoo-sourced ones (oil) never used Pyth.
        // BRTI-sourced (bitcoin) engines never use Pyth. Oil is filtered by
        // useYahooSpot but takes the WTI front month explicitly below.
        ...enabledCommodities
          .filter((c) => !c.useYahooSpot && !c.useBrtiSpot)
          .map((c) => c.pythSymbol),
        // Oil's PRIMARY spot is the Pyth front-month WTI future (2026-08-27).
        // Subscribed EXPLICITLY rather than via c.pythSymbol, which is the string
        // 'WTI' and has no feed id, and explicitly rather than leaning on
        // METALS_15M_SYMBOLS below — the 15-minute engines are independently
        // toggleable, and inheriting oil's spot from them would silently starve
        // the weekly engine the day someone turns them off. That is the same
        // coupling the comment below this one was written about, in reverse.
        ...(enabledCommodities.some((c) => c.usePythWtiSpot) ? [WTI_FRONT_MONTH_SYMBOL] : []),
        // Oil's delta-bridge (U1, 2026-11-09) reads the live WTI proxy for the MOVE
        // since the Yahoo print. Subscribed explicitly for the same reason as the
        // line above: the 15-minute engines are independently toggleable, and the
        // daily engine must not lose its bridge the day they are turned off.
        ...(enabledCommodities.some((c) => c.useYahooSpot && c.bridgeSpotWithProxy) ? [WTI_PROXY_SYMBOL] : []),
        // 15-minute engines subscribe INDEPENDENTLY. Deriving this list from
        // enabledCommodities alone silently starved 15m WTI: the weekly oil
        // engine is Yahoo-sourced and therefore filtered out above, so
        // getPrice() would have returned null forever and the engine would have
        // failed open to an empty payload on an indexed page.
        ...METALS_15M_SYMBOLS,
      ].filter((s) => hasPythFeed(s)),
    ),
  );
  startPyth(pythSymbols);
  // Bitcoin spot: free BRTI constituent basket, independent of Pyth entirely.
  // BRTI is now REQUIRED, not conditional: crypto-15m.js prices KXBTC15M off
  // it and has no Pyth fallback, so gating it on the hourly commodities'
  // useBrtiSpot flag would silently leave the 15-minute engine spot-less.
  startBrtiSpot();
  // ⛔ THE BASKET ABOVE STAYS RUNNING REGARDLESS. It is the PUBLIC spot under the
  // default licensing posture AND the fallback rung when this socket drops — a
  // fallback that only runs during an outage is the one that fails during an
  // outage. Disarmed unless CF_INDEX_IDS is set (see cfbenchmarks.js header:
  // run scripts/verify-cfbenchmarks.mjs on the machine before arming).
  startCfBenchmarks();
  // One-second public spot + the KXBTC15M book/tape capture. Research capture only —
  // nothing prices off it. Neither is a required feed, so neither can 503 /health.
  startCoinbaseWs();
  startKalshiBtc15m();
  // KXWTI15M book around EIA petroleum releases (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS A3): its own
  // socket, connected only for the release-hour windows. Not a required feed. WTI_RELEASE_RECORDER=0 to switch off.
  startWtiReleaseRecorder();
  // KXGOLD15M + KXSILVER15M book/tape capture (same factory, its own socket; GOLD B2 /
  // SILVER U6, 2026-12-14). Not a required feed. METALS15M_CAPTURE_ENABLED=0 to switch off.
  startMetals15mCapture();
  // Polymarket US 5m/15m Up/Down book + the permanent 5m ledger (the site's 5-Minute Board).
  // Not a required feed. POLY_US_UPDOWN_ENABLED=0 to switch off.
  startPolymarketUsUpdown();
  // W3-lite: tells #bot-logs the first time Polymarket US lists a new up/down horizon (30m / 4h filed for
  // no earlier than 2026-11-03). Hourly census read, not a required feed. POLY_US_HORIZON_DETECTOR_ENABLED=0 off.
  startPolymarketUsHorizonDetector();
  for (const state of engines.values()) {
    bootstrapEngine(state).catch((err) => {
      console.error(`[${state.config.commodity}] bootstrap failed`, err);
      Sentry.captureException(err);
    });
  }

  // Flow-alerts engine — polls the sidecar's /trades/recent every 5 min and
  // posts unusual-options-activity embeds to #bot-logs. Off-hours it ticks
  // but no-ops (OPRA dark). Gated by FLOW_ALERTS_ENABLED so we can flip it
  // off without a redeploy if the first soak is too noisy.
  if (process.env.FLOW_ALERTS_ENABLED !== 'false') {
    startFlowAlerts();
  } else {
    console.log('[flow-alerts] disabled via FLOW_ALERTS_ENABLED=false');
  }
}


// --- movers engine (Phase 3) ---
//
// Replaces supabase/functions/discord-market-movers. Fetches the 22-series
// Kalshi watchlist, applies vol/delta/price filters, dedupes against
// posted_alerts (24h cooldown — same window as the Edge Fn), posts top N
// gainers + losers to #market-movers, and writes feed_performance rows.
//
// Discord posting is gated on WRITER_TAG (the engine's bridge-week safety
// switch) so the soak window starts fully under operator control.

async function runMoversOnce({ isTest = false } = {}) {
  const tag = process.env.WRITER_TAG || 'delayed_test';
  try {
    moversState.scans += 1;
    moversState.lastRunAt = new Date().toISOString();
    recordTick('movers_engine');
    const all = await fetchKalshiCandidates();
    const sportsRestricted = process.env.NEXT_PUBLIC_SPORTS_RESTRICTION === '1';
    const filtered = applyMoverFilters(all, { sportsRestricted, isTest });
    moversState.candidates += filtered.length;

    // One candidate per event, then the 24h repost rule (posted market must
    // have moved another ≥5pp), then ≤4 sports + econ/politics/crypto, ≤8 lines.
    let perEvent = collapseByEvent(filtered, all);
    if (!isTest && perEvent.length > 0) {
      const lastPosts = await fetchRecentMoverPosts({ hoursWindow: 24 });
      const priceByTicker = new Map(all.map((c) => [c.ticker, c.yes_price]));
      const before = perEvent.length;
      perEvent = applyRepostRule(perEvent, lastPosts, priceByTicker);
      moversState.suppressed += before - perEvent.length;
    }
    const toPost = selectMoverLines(perEvent);

    if (toPost.length === 0) {
      console.log(
        `[movers] scanned=${all.length} candidates=${filtered.length} events=${perEvent.length} posted=0 test=${isTest}`,
      );
      return { scanned: all.length, candidates: filtered.length, posted: 0 };
    }

    if (!isTest && tag === 'delayed_test') {
      console.log(`[movers] would post ${toPost.length} line(s) (gated by writer_tag=${tag})`);
      return { scanned: all.length, candidates: filtered.length, posted: 0, gated: true };
    }

    const lines = [];
    for (const c of toPost) {
      const eventTitle = await fetchKalshiEventTitle(eventKeyOf(c));
      lines.push({ text: moverLineText(c, eventTitle), url: moverPageUrl(c) });
    }

    const sent = await postMoversAlert(lines);
    if (!sent) {
      console.warn('[movers] postMoversAlert returned false (no token?) — skipping dedup write');
      return { scanned: all.length, candidates: filtered.length, posted: 0 };
    }
    moversState.posted += toPost.length;

    if (!isTest) {
      const now = new Date().toISOString();
      await recordPostedAlerts(
        toPost.map((c) => ({
          alert_key: moverAlertKey(c),
          title: c.title.slice(0, 200),
          alert_type: 'market_movers',
          platform: 'kalshi',
          posted_at: now,
        })),
      );
      // feed_performance is also the repost ledger: fetchRecentMoverPosts reads
      // market_id + alert_price back to apply the ≥5pp rule.
      await recordFeedPerformance(
        toPost.map((c) => ({
          feed_type: 'market_movers',
          alert_id: moverAlertKey(c),
          platform: 'kalshi',
          market_id: c.ticker,
          confidence_tier: moverTier(Math.abs(c.price_change_24h)),
          direction: c.yes_price <= 50 ? 'no' : 'yes',
          alert_price: c.yes_price,
          alert_edge_pp: Math.abs(c.price_change_24h),
        })),
      );
    }

    console.log(`[movers] posted ${toPost.length} line(s) scanned=${all.length} events=${perEvent.length}`);
    return {
      scanned: all.length,
      candidates: filtered.length,
      events: perEvent.length,
      posted: toPost.length,
      lines: lines.map((l) => l.text),
    };
  } catch (err) {
    moversState.lastErrorAt = new Date().toISOString();
    console.error('[movers] run failed', err?.message || err);
    Sentry.captureException(err);
    throw err;
  }
}

function scheduleMovers() {
  if (stopRequested) return;
  const next = nextEtSlot(MOVERS_ET_HOURS.length ? MOVERS_ET_HOURS : [10, 18]);
  const delay = Math.max(1000, next.getTime() - Date.now());
  moversState.nextRunAt = next.toISOString();
  moversState.scanTimer = setTimeout(async () => {
    try {
      await runMoversOnce();
    } catch {
      /* runMoversOnce already logged + reported */
    }
    scheduleMovers();
  }, delay);
}

// --- daily canary (F8) ---
//
// One post per day to #bot-logs so SILENCE becomes a signal: if "canary ... ok"
// stops appearing, either this process is down or the Discord delivery path is
// broken — both are the silent-outage class this exists to catch. Failures are
// loud (console + Sentry) but the real alarm is a human noticing the missing
// line; that is the point.
const CANARY_UTC_HOUR = 13; // 13:00 UTC ≈ 9:00 ET, after the morning jobs
let canaryTimer = null;

function msUntilNextCanary(now = new Date()) {
  const next = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), CANARY_UTC_HOUR, 0, 0,
  ));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleCanary() {
  if (stopRequested) return;
  canaryTimer = setTimeout(async () => {
    try {
      await postBotLog(`canary ${new Date().toISOString().slice(0, 10)} ok`);
    } catch (err) {
      // Deliberately NOT the swallowed .catch(() => {}) pattern — the canary is
      // the one post whose failure must be visible somewhere.
      console.error('[canary] post failed', err?.message || err);
      Sentry.captureException(err);
    }
    scheduleCanary();
  }, msUntilNextCanary());
}

function bootstrapMovers() {
  // No run on boot: a deploy or machine restart must not post to #market-movers.
  // The first post is the next 10:00 / 18:00 ET slot.
  scheduleMovers();
}

// --- HTTP server ---

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // Liveness probe for Fly's routing health-check — 200 iff the process is up
  // and serving. Deliberately decoupled from /health (which 503s on stale feeds):
  // feed-freshness is a monitoring signal, not a reason for Fly to deregister the
  // machine and take the whole HTTP service offline. /health stays rich for alerts.
  if (url.pathname === '/alive') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/internal/liq-odds') {
    handleLiqOdds(req, res, url);
    return;
  }

  if (url.pathname === '/health') {
    const snap = snapshot();
    snap.liqOdds = liqOddsStatus();
    const liveness = evaluateLiveness();
    snap.healthy = liveness.healthy;
    snap.liveness = {
      inMarketHours: liveness.inMarketHours,
      thresholdMs: liveness.thresholdMs,
      uptimeMs: liveness.uptimeMs,
      grace: liveness.grace,
      stale: liveness.stale,
    };
    // CF Benchmarks index feed. ⛔ AGGREGATES ONLY — connection state, tick clock,
    // seq gaps, the last window_size and the capture count. NO index VALUE and no
    // running average: /health is a public endpoint and those are licensed data.
    // `avg60sWindowSizeLast` is the one that matters operationally — < 55 means CF
    // was sparse and the settlement averages we recorded are suspect.
    snap.cfBenchmarks = cfHealth();
    // KXBTC15M one-second capture (BITCOIN_15M_TECHNICAL_REBUILD T1.5). `rowsLastMin`
    // counts rows actually INSERTED, not frames received — a healthy socket is not a
    // populated table. Aggregates only; no index value.
    snap.crypto15m = { book1s: getBook1sHealth() };
    // Gold + silver 15-minute book/tape capture — same shape as book1s, plus `idle` (nothing
    // listed, socket closed on purpose) and `liveSince`.
    snap.metals15mCapture = getMetals15mCaptureHealth();
    snap.polyUsUpdown = getPolymarketUsUpdownHealth();
    snap.engine = {
      env: ENGINE_ENV,
      // Which commit is actually serving. Cheap, and its absence turned a
      // 2026-09-10 metals-15m investigation into a probe: uptime had to be
      // compared against a commit timestamp to guess at the running build.
      build: process.env.GIT_SHA || 'unknown',
      // Which calibration maps are loaded and whether any GOVERNS decisions.
      // Deployment probe: this value differs between the pre-PR-C build (absent)
      // and this one, so it can actually fail.
      calibration: calibrationStatus(),
      engineRules: engineRulesStatus(),
      commodities: {},
    };
    for (const [name, state] of engines) {
      snap.engine.commodities[name] = {
        snapshotCount: state.snapshotCount,
        lastSnapshotErrAt: state.lastSnapshotErrAt,
        currentEvent: state.currentEvent?.eventTicker || null,
        lastSnapshot: state.lastSnapshotMeta
          ? {
              generatedAt: state.lastSnapshotMeta.generatedAt,
              // Public endpoint: the PUBLIC price (Kalshi's reference for metals),
              // never the engine's vendor spot.
              spotPrice: state.lastSnapshotMeta.publicPrice ?? null,
              etfPrice: state.lastSnapshotMeta.etfPrice,
              topTier: state.lastSnapshotMeta.topTier,
              topTierInt: state.lastSnapshotMeta.topTierInt,
              strikeCount: state.lastSnapshotMeta.strikeCount,
            }
          : null,
      };
    }
    snap.engine.disabledCommodities = listAllCommodities()
      .filter((c) => !c.enabled)
      .map((c) => c.commodity);
    snap.engine.movers = {
      scans: moversState.scans,
      candidates: moversState.candidates,
      posted: moversState.posted,
      suppressed: moversState.suppressed,
      lastRunAt: moversState.lastRunAt,
      lastErrorAt: moversState.lastErrorAt,
      nextRunAt: moversState.nextRunAt ?? null,
    };
    snap.engine.macro = getMacroState();
    snap.engine.polymarket_snapshot = getPolymarketSnapshotState();
    snap.engine.polymarket_us_snapshot = getPolymarketUsSnapshotState();
    snap.engine.metals_15m = getMetals15mState();
    snap.engine.fifteen_min_board = getFifteenMinBoardState();
    // ⛔ THE FIELD THAT SEPARATES THE TWO WORLDS. When sigma is null, this says
    // whether ticks are not REACHING the buffer (nTicks ~0) or the buffer is
    // full and the estimate is being REJECTED (belowMinTicks / lastTickStale).
    // Without it the two are indistinguishable from outside the process.
    snap.engine.shortHorizon = bufferStats();
    // Prints dropped for a confidence interval too wide to be a price. WTI's
    // front-month feed runs ~27% wide; anything appearing here for gold, silver
    // or bitcoin would be new and worth looking at.
    snap.engine.pythConfidenceRejects = pythConfidenceRejects();
    // ⛔ RESEARCH — the 10s-vs-60s comparison, on the SAME buffer. Nothing
    // prices off it. This is the evidence for whether the sampling interval is
    // the reason wti's unclamped 10s sigma read 11x its ceiling.
    snap.engine.sigmaByInterval = {};
    for (const c of Object.keys(snap.engine.shortHorizon)) {
      snap.engine.sigmaByInterval[c] = {
        s10: sigmaAtInterval(c, { targetDtS: 10 }),
        s60: sigmaAtInterval(c, { targetDtS: 60 }),
      };
    }
    snap.engine.crypto_15m = getCrypto15mState();
    snap.engine.gas_snapshot = getGasSnapshotState();
    snap.engine.wc_snapshot = getWcSnapshotState();
    snap.engine.wc_espn = getWcEspnGames();
    snap.engine.wc_mispricings = getWcMispricingsState();
    snap.engine.wc_payloads = getWcPayloadsState();
    snap.engine.pair_discover = getPairDiscoverState();
    const status = liveness.healthy ? 200 : 503;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(snap));
    return;
  }

  if (url.pathname === '/dev/throw') {
    const err = new Error('dev/throw — deliberate Sentry test capture');
    Sentry.captureException(err);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'captured', message: err.message }));
    return;
  }

  // Manual trigger for ops debugging — fires one movers scan, returns the
  // result. ?test=true skips filters + dedup so it always posts something.
  if (url.pathname === '/dev/movers') {
    const isTest = url.searchParams.get('test') === 'true';
    runMoversOnce({ isTest })
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger for ops debugging — fires one macro snapshot pass and
  // returns the count of rows written. Useful for verifying the new table
  // post-deploy without waiting up to 15min for the next scheduled tick.
  if (url.pathname === '/dev/macro') {
    runMacroSnapshotOnce()
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger for ops debugging — fires one Kalshi gas snapshot pass and
  // returns the count of rows written. Useful for verifying kalshi_gas_strikes
  // post-deploy without waiting up to 15min for the next scheduled tick.
  if (url.pathname === '/dev/gas') {
    runGasSnapshotOnce()
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger for ops debugging — fires one Polymarket Gamma snapshot
  // pass and returns the count of rows written. Useful for verifying the new
  // table post-deploy without waiting up to 15min for the next scheduled tick.
  if (url.pathname === '/dev/poly') {
    runPolymarketSnapshotOnce()
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger — one WC snapshot scan across all four feeds. Useful for
  // ops debugging and the post-merge soak window.
  if (url.pathname === '/dev/wc') {
    runWcSnapshotOnce()
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // PR 4 — manual mispricing trigger. Reads sim_latest × market_latest as-is
  // (no fresh snapshot fetch) so it's safe to fire ad-hoc during the soak
  // without blowing through the Odds API quota.
  if (url.pathname === '/dev/wc-mispricings') {
    runWcMispricingsOnce()
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger for pair-discover — useful for verifying the LLM flow and
  // ANTHROPIC_API_KEY wiring without waiting for the 24h cadence. ?force=true
  // bypasses the lastRunAt short-circuit.
  if (url.pathname === '/dev/pair-discover') {
    const force = url.searchParams.get('force') === 'true';
    runPairDiscoverOnce({ force })
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // PR 5 — manual payload-rebuild trigger. Pure read+upsert (no Kalshi /
  // Polymarket fetches), safe to fire on demand for ops debugging.
  if (url.pathname === '/dev/wc-payloads') {
    runWcPayloadsOnce()
      .then((result) => {
        res.writeHead(result.ok === false ? 500 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  // Manual trigger for ops debugging — fires one snapshot for the named
  // commodity, returns the result.
  if (url.pathname === '/dev/snapshot') {
    const commodity = url.searchParams.get('commodity') || 'silver';
    const state = engines.get(commodity);
    if (!state) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `unknown or disabled commodity: ${commodity}` }));
      return;
    }
    runSnapshotOnce(state)
      .then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, meta: state.lastSnapshotMeta }));
      })
      .catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found', path: url.pathname }));
});

server.listen(PORT, () => {
  console.log(
    `[http] listening on :${PORT} env=${ENGINE_ENV} writer_tag=${process.env.WRITER_TAG || 'delayed_test'} commodities=${enabledCommodities.map((c) => c.commodity).join(',')}`,
  );
});

// DB_FREEZE U1 (2026-11-12): db_ping every 30 s from outside the database; alarms to #bot-logs.
// Feed db_heartbeat on /health, never required. Never throws.
startDbHeartbeat();

startKalshi().catch((err) => {
  console.error('[kalshi] startup failed', err);
  Sentry.captureException(err);
});

bootstrapAll().catch((err) => {
  console.error('[engine] bootstrap failed', err);
  Sentry.captureException(err);
});

bootstrapMovers();

scheduleCanary();

bootstrapMacro();

bootstrapPolymarketSnapshot();

// Polymarket US (venue='us'). No-ops unless POLY_US_ENABLED=1.
bootstrapPolymarketUsSnapshot();

// Gold/Silver 15-minute windows (KXGOLD15M / KXSILVER15M). Writes one
// widget_payloads row per tool while a window is live; backs off to a 5-min
// re-check when Kalshi lists nothing (weekends are dark). METALS_15M_ENABLED=0
// to switch off without a redeploy.
bootstrapMetals15m();
bootstrapCrypto15m();

// Every Kalshi 15-minute series' live + next window → ONE widget_payloads row
// (`fifteen-min-open`) every ~15 s; the site's 15-minute board and MCP tool read it
// first. FIFTEEN_MIN_BOARD_ENABLED=0 to switch off (the site falls back to Kalshi).
bootstrapFifteenMinBoard();

bootstrapGasSnapshot();

// WC sunset 2026-07-24 — tournament over, all WC feeds dead. The snapshot loop
// already early-returns on empty feeds; disabling the bootstrap stops the idle
// 30-min tick entirely. Re-enable only if the World Cup pipeline is revived.
// bootstrapWcSnapshot();

bootstrapPairDiscover();

// --- shutdown ---

async function shutdown(signal) {
  console.log(`[shutdown] ${signal} received`);
  stopRequested = true;
  for (const state of engines.values()) {
    if (state.snapshotTimer) clearTimeout(state.snapshotTimer);
    if (state.eventRefreshTimer) clearInterval(state.eventRefreshTimer);
  }
  if (moversState.scanTimer) clearTimeout(moversState.scanTimer);
  if (canaryTimer) clearTimeout(canaryTimer);
  stopMacro();
  stopPolymarketSnapshot();
  stopPolymarketUsSnapshot();
  stopMetals15m();
  stopFifteenMinBoard();
  stopCrypto15m();
  stopGasSnapshot();
  stopWcSnapshot();
  stopPairDiscover();
  stopKalshi();
  stopAllPyth();
  stopBrtiSpot();
  stopCfBenchmarks();
  stopAllOptionsFeeds();
  stopYahooOil();
  if (calibrationTimer) clearInterval(calibrationTimer);
  server.close(() => {
    console.log('[shutdown] http closed');
    process.exit(0);
  });
  setTimeout(() => {
    console.warn('[shutdown] forced exit');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
  Sentry.captureException(reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  Sentry.captureException(err);
});
