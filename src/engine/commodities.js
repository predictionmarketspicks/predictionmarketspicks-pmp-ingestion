// Per-commodity static config — single registry consumed by every engine
// (silver/gold/oil/copper) and by the multi-engine bootstrap in src/index.js.
//
// Each entry is plan §10 input. Adding a commodity = one entry here + one thin
// wrapper file in src/engine/. The shared compute fn in commodity-base.js
// reads the rest from the row passed in.
//
// Spot/chain feed source per commodity (May 16 2026; metals updated 2026-09-23):
//   silver   Swissquote XAG/USD + Databento SLV.OPT (real-time, default provider)
//   gold     Swissquote XAU/USD + Databento GLD.OPT (real-time)
//            The metals spot is Swissquote's PUBLIC interbank quote since
//            2026-09-23 (src/feeds/swissquote.js, routed through feeds/pyth.js
//            getPrice under the unchanged 'XAU/USD' / 'XAG/USD' keys — Pythnet's
//            accounts went dead 2026-09-22). Kalshi still SETTLES on Pyth (gated
//            Metal.Index.*), so it is a measured proxy. It is an internal model
//            input: public surfaces print Kalshi's locked 15-minute reference
//            (publicPriceSource below), never the quote.
//   oil      Yahoo CL=F /  + Databento USO.OPT   (hybrid: Yahoo spot for
//            CLM26.NYM                            contract-aware WTI accuracy,
//                                                 Databento for real-time IV chain)
//   bitcoin  Pyth BTC/USD  + Databento IBIT.OPT  (Phase 4 — daily Kalshi
//                                                 strike markets KXBTCD twice
//                                                 per session at 9am + 5pm ET)
//   copper   Pyth XCU/USD  — UNVERIFIED, no Pyth feed ID configured. Engine
//                            fails open when getPrice() returns null.
//
// Per-commodity `useYahooSpot` flag flips the spot source in commodity-base.js
// from Pyth to src/feeds/yahoo-oil.js. Chain always comes from the active
// options provider (Databento default; Massive fallback via OPTIONS_PROVIDER).
// Per-commodity `bypassWriterTag` flag exempts a feed from the WRITER_TAG
// gate that suppresses Discord posts + Vercel revalidation. Used for oil so
// it can post normally while silver/gold remain gated under delayed_test
// awaiting their replacement real-time source.
//
// `enabled` flag: false = engine bootstraps but no-ops. Lets the multi-engine
// scheduler ship without a real feed source for copper. Flip to true once
// the spot feed is wired.

import {
  SNAPSHOT_INTERVAL_MARKET_MS,
  SNAPSHOT_INTERVAL_OFF_MS,
  SNAPSHOT_INTERVAL_EXPIRATION_MS,
  BTC_SNAPSHOT_INTERVAL_MARKET_MS,
  BTC_STRIKE_BAND_PCT,
  BTC_MIN_SECONDS_TO_CLOSE,
} from './thresholds.js';
import { isOptionsMarketOpen, isOptionsSettleClose } from '../feeds/massive.js';

const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/**
 * KXBTCD event ticker → its close instant. Tickers encode the ET wall clock of the close: KXBTCD-26DEC0917 closes
 * 2026-12-09 17:00 ET. Exported for tests; null when the ticker does not parse.
 */
export function kxbtcdCloseMs(eventTicker) {
  const m = String(eventTicker).match(/-(\d{2})([A-Z]{3})(\d{2})(\d{2})$/);
  if (!m || MON[m[2]] == null) return null;
  const y = 2000 + Number(m[1]), mo = MON[m[2]], d = Number(m[3]), h = Number(m[4]);
  // ET offset for that date: probe noon UTC of the day (DST changes at 2 AM, never inside the settle hours).
  const probe = new Date(Date.UTC(y, mo, d, 12));
  const etNoon = new Date(probe.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const offsetMs = probe.getTime() - Date.UTC(etNoon.getFullYear(), etNoon.getMonth(), etNoon.getDate(), etNoon.getHours(), etNoon.getMinutes());
  return Date.UTC(y, mo, d, h) + offsetMs;
}

/**
 * Bitcoin's event filter (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1 step 1). Flag off: today's filter,
 * byte for byte — the ET close hour 10–16. Flag on: inside the options window, options-session events only; outside
 * it, every other (after-hours) hourly event still open. No event is ever priced by both models.
 */
export function bitcoinEventFilter(ev, { afterHoursEnabled, nowMs = Date.now() } = {}) {
  const m = String(ev?.event_ticker).match(/(\d{2})$/);
  if (!m) return false;
  if (!afterHoursEnabled) {
    const hour = Number(m[1]);
    return hour >= 10 && hour <= 16;
  }
  const closeMs = kxbtcdCloseMs(ev.event_ticker);
  if (closeMs == null) return false;
  if (isOptionsMarketOpen(new Date(nowMs))) return isOptionsSettleClose(closeMs);
  return !isOptionsSettleClose(closeMs) && closeMs > nowMs;
}

/**
 * The scheduler's one exception to the market-closed dormant gate (site handoff B1 step 2): the wake interval for
 * an engine whose after-hours read is switched on, else null (stay dormant). The expiration burst and the open
 * market never reach here; every commodity without `afterHours.enabled` returns null. Pure; index.js calls it.
 */
export function afterHoursWakeMs(config, { inBurst, marketOpen }) {
  if (inBurst || marketOpen) return null;
  return config?.afterHours?.enabled === true ? config.afterHours.snapshotIntervalMs : null;
}

export const COMMODITIES = {
  silver: {
    commodity: 'silver',
    // The alert IS the minted pick (MCP_FULL_SWEEP_AND_METALS_PAIR_2026-10-30 A3, the
    // bitcoin rule since 2026-09-22). Alerting the snapshot's top edge upstream of the mint
    // left 15 gold/silver alerts in edge_alerts (10-06 → 10-28) with no tool_picks row:
    // published, never graded. Delivery only — no gate.
    alertOnPickOnly: true,
    // ⛔ DAILY, not weekly. Kalshi paused the weekly metals series after
    // 2026-09-04T21:00Z (KXGOLDW / KXSILVERW had zero open events) and added a
    // DAILY series. The weekly series is listing again from the 2026-10-09 event
    // (KXGOLDW-26DEC3117 / KXSILVERW-26DEC3117 open on 2026-12-28); this engine
    // reads the daily ladder only until the weekly WATCH lanes land (site repo
    // EDGE_TOOLS_DEFENDABLE_BUSINESS_CRYPTO_2026-12-27 E2). In September the
    // engines sat pointed at the
    // dead ticker for four days: no currentEvent, so runSnapshotOnceInner warns
    // and returns BEFORE recordTick, which is silence rather than an error, and
    // /health said status:ok throughout because these feeds are not
    // markFeedRequired. Nothing was broken except the ticker.
    // Settlement source is UNCHANGED and verified 2026-09-08 against
    // /series/<t>.settlement_sources: KXGOLDD -> "Pyth - Gold",
    // KXSILVERD -> "Pyth - Silver", identical to the weekly series, so
    // pythSymbol / spotLabel below stay correct.
    // Handoff: handoffs/GOLD_SILVER_WEEKLY_MARKET_DELISTED_2026-09-08.md
    // Kalshi lists this series Mon–Thu (verified 2026-11-10: no Friday event Jul 23 → Nov 9).
    // On Friday the front event is Monday's. Correct — do not add a same-day guard.
    seriesTicker: 'KXSILVERD',
    underlyingEtf: 'SLV',
    pythSymbol: 'XAG/USD',
    spotUnit: '$/oz',
    // What public surfaces print (Discord `Spot (…)`, /health) — Kalshi's own locked
    // 15-minute reference, never the engine's spot quote (Benny 2026-09-23: "use
    // kalshi instead"). See metals-15m.js getMetals15mReference.
    spotLabel: 'Kalshi 15-min reference',
    publicPriceSource: 'kalshi_15m_reference',
    enabled: true,
    // V2 cutover (2026-05-21): physical-measure prob drives direction/
    // confidence/tier/routing. drift.js + vol.js outputs feed
    // probAboveStrikePhysical; if either fails this tick the row falls back
    // to the V1 risk-neutral edge silently. See commodity-base.js v2Eligible
    // gate.
    useV2Cutover: true,
    // FRED skip: no clean daily silver spot equivalent on FRED (LBMA silver
    // is monthly only). Revisit if a daily series surfaces. See handoffs/
    // BATCH_FRED_P5_AND_TRACKER_P2_2026-05-10.md.
    fredSeriesId: null,
    // Spot is a sub-second public quote (Swissquote since 2026-09-23); 5 min without
    // a tick means the feed is dead, not quiet. Demotes tier — see commodity-base.js
    // staleness gate.
    maxSpotAgeMs: 5 * 60 * 1000,
    snapshotIntervalMarketMs: SNAPSHOT_INTERVAL_MARKET_MS,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: SNAPSHOT_INTERVAL_EXPIRATION_MS,
    // OPRA is dark off-hours and the SLV options book doesn't move, so
    // writing snapshots overnight just upserts duplicate rows into
    // commodity_edge_signals. Engine sleeps the snapshot loop off-hours
    // and resumes at 9:30 AM ET. Pairs with requiredOffHours:false on the
    // databento_slv readiness gate (src/index.js).
    pauseSnapshotsOffHours: true,
    // Intraday history retention (INTRADAY_EDGE_HISTORY_2026-07-05). Append the
    // banded strike subset to commodity_edge_intraday every tick; nightly rollup
    // + 7-day prune handle the rest. Band = ±intradayBandPct of spot ∪ live book.
    // --- Containment kit ported from bitcoin (EDGE_MARKETS §1.1, 2026-08-31) ---
    // Metals/oil shipped raw probAboveStrikePhysical with none of bitcoin's
    // post-incident guards. Observed live 2026-08-28: at T=2h, gold σ_blend
    // ≈0.14 → σ√τ ≈0.21%; a strike 0.5% OTM prints d₂=2.37 → model 99.1% vs a
    // 79¢ book → +20pp "edge" → STRONG in edge_alerts. Bitcoin's measured
    // version of the same disease: claimed 0.794, realized 0.481.
    //
    // Graduated tier ceiling by minutes-to-close — same mechanism as bitcoin's,
    // scaled to the daily/weekly settle horizon (bitcoin is hourly, so its
    // 30/10/2 ladder would sit entirely inside the window where the Aug 28 row
    // fired). STRONG needs ≥120min (the observed T=2h failure is inside it),
    // MODERATE ≥30min, SPECULATIVE ≥5min; inside 5min every row goes PASS.
    tierCeilingByMinutes: { STRONG: 120, MODERATE: 30, SPECULATIVE: 5 },
    // Post-spread, side-aware BUY gate (mechanism: commodity-base.js
    // postSpreadSideGate). YES must clear its ask-side spread by ≥5pp
    // (MIN_EDGE_PP), or ≥10pp when yesAsk ≥70¢ (favorite band, via the default
    // yesFavorite knobs — model saturation is worst exactly where the Aug 28
    // row sat); YES under 15¢ is suppressed (longshot band). NO side stays
    // ENABLED here — unlike bitcoin, there is no adverse live NO record for
    // this engine — but at the stricter 10pp post-spread bar.
    postSpreadGate: true,
    // Net of the Kalshi fee too (§1.4, 2026-08-31). The spread was already
    // charged; a fee peaking at 1.75c on a 50c contract is most of a thin edge,
    // so a tier computed without it was never a claim about money. Published
    // counts fall by design — that is the point, and it is recorded in
    // tool_changes for each of the four surfaces.
    chargeFees: true,
    // μ = 0 (EDGE_MARKETS §2.4, 2026-08-31). The 60-day trailing drift carried
    // no information at the horizons we price and only displaced the model CDF.
    // Measured, not assumed: see the backtest note in commodity-base.js.
    // Bitcoin is NOT here — its drift path is the short-horizon momentum μ,
    // already zeroed at BTC_MU_SCALE.
    driftMuScale: 0,
    minEdgePpNoSide: 0.1,
    noSideEnabled: true,
    // Variance clock, SHADOW (METALS_EDGE_VARIANCE_CLOCK_2026-10-23): writes prob_clock
    // beside prob_physical; nothing published reads it until promotion (PART 3).
    varianceClock: true,
    intradayHistory: true,
    intradayBandPct: 0.10,
  },
  gold: {
    commodity: 'gold',
    // The alert IS the minted pick (MCP_FULL_SWEEP_AND_METALS_PAIR_2026-10-30 A3, the
    // bitcoin rule since 2026-09-22). Alerting the snapshot's top edge upstream of the mint
    // left 15 gold/silver alerts in edge_alerts (10-06 → 10-28) with no tool_picks row:
    // published, never graded. Delivery only — no gate.
    alertOnPickOnly: true,
    // ⛔ DAILY, not weekly. Kalshi paused the weekly metals series after
    // 2026-09-04T21:00Z (KXGOLDW / KXSILVERW had zero open events) and added a
    // DAILY series. The weekly series is listing again from the 2026-10-09 event
    // (KXGOLDW-26DEC3117 / KXSILVERW-26DEC3117 open on 2026-12-28); this engine
    // reads the daily ladder only until the weekly WATCH lanes land (site repo
    // EDGE_TOOLS_DEFENDABLE_BUSINESS_CRYPTO_2026-12-27 E2). In September the
    // engines sat pointed at the
    // dead ticker for four days: no currentEvent, so runSnapshotOnceInner warns
    // and returns BEFORE recordTick, which is silence rather than an error, and
    // /health said status:ok throughout because these feeds are not
    // markFeedRequired. Nothing was broken except the ticker.
    // Settlement source is UNCHANGED and verified 2026-09-08 against
    // /series/<t>.settlement_sources: KXGOLDD -> "Pyth - Gold",
    // KXSILVERD -> "Pyth - Silver", identical to the weekly series, so
    // pythSymbol / spotLabel below stay correct.
    // Handoff: handoffs/GOLD_SILVER_WEEKLY_MARKET_DELISTED_2026-09-08.md
    // Kalshi lists this series Mon–Thu (verified 2026-11-10: no Friday event Jul 23 → Nov 9).
    // On Friday the front event is Monday's. Correct — do not add a same-day guard.
    seriesTicker: 'KXGOLDD',
    underlyingEtf: 'GLD',
    pythSymbol: 'XAU/USD',
    spotUnit: '$/oz',
    // What public surfaces print (Discord `Spot (…)`, /health) — Kalshi's own locked
    // 15-minute reference, never the engine's spot quote (Benny 2026-09-23: "use
    // kalshi instead"). See metals-15m.js getMetals15mReference.
    spotLabel: 'Kalshi 15-min reference',
    publicPriceSource: 'kalshi_15m_reference',
    enabled: true,
    // V2 cutover — see commodities.silver.useV2Cutover note.
    useV2Cutover: true,
    // FRED skip (2026-08-19): GOLDPMGBD228NLBM (LBMA gold PM fix) returns HTTP
    // 400 from the FRED API — surfaced as `fred_goldpmgbd228nlbm: FRED 400` on
    // /health. FRED withdrew the LBMA precious-metal series over licensing, so
    // this is gone, not flaky. Left as-is it fails EVERY tick and the divergence
    // cross-check below never runs, which means gold silently lost its stale-spot
    // guard while still looking configured. Null opts out honestly, exactly as
    // silver already does. Revisit if a daily gold series surfaces on FRED.
    fredSeriesId: null,
    // Spot is a sub-second public quote (Swissquote since 2026-09-23); 5 min without
    // a tick means the feed is dead, not quiet. Demotes tier — see commodity-base.js
    // staleness gate.
    maxSpotAgeMs: 5 * 60 * 1000,
    snapshotIntervalMarketMs: SNAPSHOT_INTERVAL_MARKET_MS,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: SNAPSHOT_INTERVAL_EXPIRATION_MS,
    // Same as silver — OPRA dark off-hours, GLD book frozen, no new info to
    // surface. See commodities.silver.pauseSnapshotsOffHours.
    pauseSnapshotsOffHours: true,
    // Intraday history retention — see commodities.silver.intradayHistory.
    // --- Containment kit ported from bitcoin (EDGE_MARKETS §1.1, 2026-08-31) ---
    // Metals/oil shipped raw probAboveStrikePhysical with none of bitcoin's
    // post-incident guards. Observed live 2026-08-28: at T=2h, gold σ_blend
    // ≈0.14 → σ√τ ≈0.21%; a strike 0.5% OTM prints d₂=2.37 → model 99.1% vs a
    // 79¢ book → +20pp "edge" → STRONG in edge_alerts. Bitcoin's measured
    // version of the same disease: claimed 0.794, realized 0.481.
    //
    // Graduated tier ceiling by minutes-to-close — same mechanism as bitcoin's,
    // scaled to the daily/weekly settle horizon (bitcoin is hourly, so its
    // 30/10/2 ladder would sit entirely inside the window where the Aug 28 row
    // fired). STRONG needs ≥120min (the observed T=2h failure is inside it),
    // MODERATE ≥30min, SPECULATIVE ≥5min; inside 5min every row goes PASS.
    tierCeilingByMinutes: { STRONG: 120, MODERATE: 30, SPECULATIVE: 5 },
    // Post-spread, side-aware BUY gate (mechanism: commodity-base.js
    // postSpreadSideGate). YES must clear its ask-side spread by ≥5pp
    // (MIN_EDGE_PP), or ≥10pp when yesAsk ≥70¢ (favorite band, via the default
    // yesFavorite knobs — model saturation is worst exactly where the Aug 28
    // row sat); YES under 15¢ is suppressed (longshot band). NO side stays
    // ENABLED here — unlike bitcoin, there is no adverse live NO record for
    // this engine — but at the stricter 10pp post-spread bar.
    postSpreadGate: true,
    // Net of the Kalshi fee too (§1.4, 2026-08-31). The spread was already
    // charged; a fee peaking at 1.75c on a 50c contract is most of a thin edge,
    // so a tier computed without it was never a claim about money. Published
    // counts fall by design — that is the point, and it is recorded in
    // tool_changes for each of the four surfaces.
    chargeFees: true,
    // μ = 0 (EDGE_MARKETS §2.4, 2026-08-31). The 60-day trailing drift carried
    // no information at the horizons we price and only displaced the model CDF.
    // Measured, not assumed: see the backtest note in commodity-base.js.
    // Bitcoin is NOT here — its drift path is the short-horizon momentum μ,
    // already zeroed at BTC_MU_SCALE.
    driftMuScale: 0,
    minEdgePpNoSide: 0.1,
    noSideEnabled: true,
    // Variance clock, SHADOW (METALS_EDGE_VARIANCE_CLOCK_2026-10-23): writes prob_clock
    // beside prob_physical; nothing published reads it until promotion (PART 3).
    varianceClock: true,
    intradayHistory: true,
    intradayBandPct: 0.10,
  },
  oil: {
    commodity: 'oil',
    // The alert IS the minted pick (MCP_FULL_SWEEP_AND_METALS_PAIR_2026-10-30 A3, the
    // bitcoin rule since 2026-09-22). Alerting the snapshot's top edge upstream of the mint
    // left 15 gold/silver alerts in edge_alerts (10-06 → 10-28) with no tool_picks row:
    // published, never graded. Delivery only — no gate.
    alertOnPickOnly: true,
    seriesTicker: 'KXWTI',
    underlyingEtf: 'USO',
    pythSymbol: 'WTI', // not used when useYahooSpot is true; kept for shape parity
    spotUnit: '$/bbl',
    spotLabel: 'Yahoo named-month WTI contract, bridged to now (CL=F continuous fallback)',
    enabled: true,
    // Delta-bridge (OIL_EDGE_DEEP_DIVE_2026-11-09 U1; mechanism commodity-base.js
    // bridgeOilSpot). The Yahoo named-month print stays the LEVEL anchor; the live
    // WTI proxy the 15-min engine runs supplies the MOVE since that print. Measured
    // before: 15-minute staircase vs the live book, mean |diff| 27¢ / p90 64¢ on a
    // 50¢ strike step (461 paired snapshots, 30 d). spot_source becomes
    // `yahoo_<contract>_bridged`; the proxy itself is never written or displayed.
    // Set false to revert to the raw print in one line (the age gate below then
    // demotes every row, so revert both together).
    bridgeSpotWithProxy: true,
    // 120 s: a bridged spot is as-of the proxy's last print (~3 s cadence). Older
    // means the bridge fell back to the raw 10–20 min delayed quote — demote the
    // tier like a dead metals feed. Pre-U1 oil deliberately had no gate.
    maxSpotAgeMs: 120_000,
    // V2 cutover — see commodities.silver.useV2Cutover note.
    useV2Cutover: true,
    // USO-synthetic DISABLED 2026-05-22 (same day it shipped). Databento's
    // parity-derived USO underlyingPrice has been reporting ~$142 (real
    // USO ~$77) for days — this didn't matter while spot came from Yahoo
    // CL=F because the bad number only affected IV-smile relative
    // moneyness. Once the synthetic path treated that USO as truth and
    // multiplied by wti_per_uso, every WTI snapshot ran ~15% high
    // ($111.62 vs Kalshi-implied $98), producing fake +20-50pp BUY YES
    // signals across all in-money strikes. Do NOT re-enable until
    // deriveEtfSpotByParity in feeds/databento.js returns ~real USO.
    // Tracking: handoffs/OIL_USO_SYNTHETIC_DISABLE_2026-05-22.md
    useUsoSynthetic: false,
    // NEW PRIMARY 2026-08-27: Pyth front-month WTI future, read free off Pythnet
    // (src/feeds/pythnet.js). KXWTI settles on the ICE WTI front-month, and Pyth
    // publishes exactly that contract, auto-rolling by expiry — so this tracks the
    // settled instrument instead of a 15-min-delayed continuous scrape, and needs
    // no contract-aware rollover hack. Kalshi settles the sibling KXWTI15M series
    // on Pyth WTI, and an earlier in-repo study put it at 99.5% verdict agreement
    // with the front month (src/engine/metals-15m.js header).
    //
    // Why this became worth doing now: oil had been running on the THIRD rung of a
    // three-rung ladder for at least 3 weeks — 900/900 rows `yahoo_cl_f`, with
    // rung 1 (USO-synthetic) deliberately disabled and rung 2 (contract-aware
    // Yahoo, which writes its own `yahoo_<contract>_nym` source) producing nothing.
    // Yahoo also flaps past its 17-min staleness threshold, which is what made
    // /health report unhealthy.
    //
    // ⚠️ Still a PROXY. KXWTI settles on ICE and we do not have ICE. This is a
    // better proxy, not the settlement source — do not describe it as one.
    // Yahoo stays wired below as fallback; set this false to revert in one line.
    //
    // ⛔ OFF since 2026-09-30: free Pythnet is dead (rpcpool 403, api2 fetch failed;
    // the metals' pyth_* slots are served by Swissquote since 09-23), so this rung
    // has failed every tick since 2026-09-14 20:01 UTC. The primary is now the
    // contract-aware Yahoo NAMED month below, which reads the month from the
    // market's own rules_primary — measured 09-28 at a mean 0.07 miss vs the KXWTI
    // settle over 11 settles. Continuous CL=F stays as the last rung and alerts
    // #bot-logs after 15 min (MODEL_FORENSICS_AND_PIPELINE_REPAIR_2026-09-30).
    usePythWtiSpot: false,
    useYahooSpot: true,
    bypassWriterTag: true,
    // Contract-aware spot (Part B of OIL_EDGE_WTI_ROLLOVER_FIX_2026-05-13).
    // SECONDARY fallback after Phase B 2026-05-22. When useUsoSynthetic
    // can't anchor (FRED outage, USO prev_close fetch failure, empty
    // chain so no live USO mid), we drop to this path: resolve the active
    // settle contract from Kalshi series metadata and pull the matching
    // Yahoo specific-month spot (CLM26.NYM etc.). Tertiary is CL=F
    // continuous via getOilSpot below.
    useContractAwareSpot: true,
    // FRED Phase 5: WTI Cushing daily close. Critical given the Yahoo CL=F
    // path is the most fragile of the four feeds.
    fredSeriesId: 'DCOILWTICO',
    snapshotIntervalMarketMs: SNAPSHOT_INTERVAL_MARKET_MS,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: SNAPSHOT_INTERVAL_EXPIRATION_MS,
    // OPRA dark off-hours: USO chain stops updating overnight even though
    // Yahoo CL=F continues to print on Globex/Asia. Writing snapshots with
    // a frozen IV smile + a moving spot would just upsert misleading rows.
    // Pairs with requiredOffHours:false on the databento_uso readiness gate.
    pauseSnapshotsOffHours: true,
    // Intraday history retention — see commodities.silver.intradayHistory.
    // --- Containment kit ported from bitcoin (EDGE_MARKETS §1.1, 2026-08-31) ---
    // Metals/oil shipped raw probAboveStrikePhysical with none of bitcoin's
    // post-incident guards. Observed live 2026-08-28: at T=2h, gold σ_blend
    // ≈0.14 → σ√τ ≈0.21%; a strike 0.5% OTM prints d₂=2.37 → model 99.1% vs a
    // 79¢ book → +20pp "edge" → STRONG in edge_alerts. Bitcoin's measured
    // version of the same disease: claimed 0.794, realized 0.481.
    //
    // Graduated tier ceiling by minutes-to-close — same mechanism as bitcoin's,
    // scaled to the daily/weekly settle horizon (bitcoin is hourly, so its
    // 30/10/2 ladder would sit entirely inside the window where the Aug 28 row
    // fired). STRONG needs ≥120min (the observed T=2h failure is inside it),
    // MODERATE ≥30min, SPECULATIVE ≥5min; inside 5min every row goes PASS.
    tierCeilingByMinutes: { STRONG: 120, MODERATE: 30, SPECULATIVE: 5 },
    // Post-spread, side-aware BUY gate (mechanism: commodity-base.js
    // postSpreadSideGate). YES must clear its ask-side spread by ≥5pp
    // (MIN_EDGE_PP), or ≥10pp when yesAsk ≥70¢ (favorite band, via the default
    // yesFavorite knobs — model saturation is worst exactly where the Aug 28
    // row sat); YES under 15¢ is suppressed (longshot band). NO side stays
    // ENABLED here — unlike bitcoin, there is no adverse live NO record for
    // this engine — but at the stricter 10pp post-spread bar.
    postSpreadGate: true,
    // Net of the Kalshi fee too (§1.4, 2026-08-31). The spread was already
    // charged; a fee peaking at 1.75c on a 50c contract is most of a thin edge,
    // so a tier computed without it was never a claim about money. Published
    // counts fall by design — that is the point, and it is recorded in
    // tool_changes for each of the four surfaces.
    chargeFees: true,
    // μ = 0 (EDGE_MARKETS §2.4, 2026-08-31). The 60-day trailing drift carried
    // no information at the horizons we price and only displaced the model CDF.
    // Measured, not assumed: see the backtest note in commodity-base.js.
    // Bitcoin is NOT here — its drift path is the short-horizon momentum μ,
    // already zeroed at BTC_MU_SCALE.
    driftMuScale: 0,
    minEdgePpNoSide: 0.1,
    noSideEnabled: true,
    // Variance clock, LIVE (OIL_EDGE_DEEP_DIVE_2026-11-09 U2; Benny: no shadow).
    // Measured WTI 15-min variance by ET hour (6 weeks, 1.0 = hour mean): 8h 2.3 ·
    // 9h 1.8 · 10h 2.0 · 11h 2.6 · 12h 2.7 · 13h 1.1 · 14h 1.2 · 15h 0.7 · 16h 0.3 ·
    // 17–19h 0.1–0.2. Calendar time priced the 9:36 → 14:30 horizon at weight 1 when
    // the true weight is ≈ 2 (σ ≈ 30 % too low, morning tails too thin) and the
    // 2:40 PM next-day mint through the dead overnight at weight 1 (tails too fat).
    // clockGoverns: when the newest oil clock row is ACTIVE and fresh (≤ 14 d),
    // prob_physical is priced on T_clock; prob_clock is still written beside it
    // (equal to prob_physical while governing — the queryable marker). A shadow
    // or stale row writes prob_clock only, exactly as gold/silver do today.
    // Oil-only: the metals promotion is the Loop v2 auto-promote's call, not this.
    varianceClock: true,
    clockGoverns: true,
    intradayHistory: true,
    intradayBandPct: 0.10,
  },
  bitcoin: {
    commodity: 'bitcoin',
    // KXBTCD = "Bitcoin price Above/below" — HOURLY strike-event contracts
    // settling at the top of every hour, 24/7. Settlement is a 60-second
    // TWAP of the CF Benchmarks BRTI bitcoin reference rate over the minute
    // leading up to the hour. (Verified 2026-05-16 via /trade-api/v2/series:
    // frequency=hourly, tags include "Hourly", settlement_sources points to
    // CF Benchmarks BRTI.) Strikes are floor_strike numerics (e.g. $108,000)
    // parsed as-is by kalshi-event.js.
    seriesTicker: 'KXBTCD',
    // IBIT (BlackRock iShares Bitcoin Trust) — by far the most liquid US
    // spot-BTC ETF chain; FBTC and BITB trade an order of magnitude less.
    // OPRA NBBO via Databento sidecar (DATABENTO_SYMBOLS must include
    // IBIT.OPT — see project memory databento-phase1-live for the secret).
    underlyingEtf: 'IBIT',
    // Pyth Crypto.BTC/USD — verified 2026-05-16 against Hermes
    // (price returned $78,052 in spot check). 24/7 feed; engine still pauses
    // snapshots off-hours because the IBIT chain is frozen overnight and
    // running edge math against a stale smile would just chase moving spot.
    // ⚠️ RETAINED FOR REFERENCE ONLY — bitcoin no longer reads Pyth. See
    // useBrtiSpot below. Left in place because kalshi-event.js and the docs
    // still describe the symbol, and deleting it makes the diff read as if the
    // symbol were wrong rather than unused.
    pythSymbol: 'BTC/USD',
    spotUnit: '$/BTC',
    // ⛔ spotLabel DESCRIBES THE DISPLAYED NUMBER, and it is rendered publicly —
    // src/delivery/discord.js prints `Spot (${meta.spotLabel})` beside the value in
    // the #cmdty-edge embed. The displayed value is `btcSpot.pub`, the PUBLIC
    // exchange basket, so this must keep naming the basket. Calling it "CF
    // Benchmarks BRTI" would label a basket median as the licensed index — wrong
    // twice over: factually, and as a redistribution claim about a number that is
    // not the index. The fact that the MODEL prices on the index is stated in the
    // methodology copy on site, which is a statement about method, not data.
    spotLabel: 'BRTI constituent basket',
    // Spot comes from the free BRTI-constituent basket (Coinbase, Kraken,
    // Bitstamp, Gemini), NOT Pyth. Kalshi settles KXBTCD on the CF Benchmarks
    // BRTI, which is COMPUTED from those exchanges — so this is a step toward
    // the settlement number, not away from it. Pyth was always a proxy, and as
    // of the 2026-08-26 Core upgrade it is also a paid one.
    // ⛔ Do NOT set this on silver/gold: Kalshi settles those on Pyth itself.
    useBrtiSpot: true,
    enabled: true,
    // V2 cutover ON (2026-07-27). The 05-21 "drift <=0.15pp at hourly T"
    // rationale was written for the +/-3.0-capped 60d drift — true but moot:
    // the TWAP path's mu is the SHORT-HORIZON Pyth-buffer momentum (see
    // resolveTwapMu in commodity-base.js), raw and horizon-capped. Zero-mu
    // risk-neutral kept printing fade-the-trend BUY NOs on trend days
    // (0-fers 7/7, 7/14, 7/24, 7/27; post-7/21 NO picks 1-for-15 live).
    // Replay on 169 settled picks 6/29-7/27: kept-pick hit 49%->64%
    // (72% YES-only), ROI positive in BOTH halves of the window. Full
    // methodology + rollback: handoffs/BITCOIN_V2_CUTOVER_2026-07-27.md.
    useV2Cutover: true,
    // Momentum shrinkage lambda + annualized cap for the TWAP-path physical mu.
    // V2.2 (2026-08-13): 0.4 -> 0. Momentum is OFF — the drift term only ever
    // displaced the CDF, never informed it. The +/-12 cap BOUND on 57% of rows
    // on a median day (99% on 8/13) with a sign that flipped daily, moving the
    // whole model distribution ~0.26 sigma; measured against the live board it
    // was ~70% of a -0.49 sigma median error. Rationale in full: thresholds.js
    // BTC_MU_SCALE. Cap kept but inert (0 x anything is 0).
    // Env-free config so a tune stays a one-line diff + redeploy.
    shortHorizonMuScale: 0,
    shortHorizonMuCapAnnual: 12,
    // FRED skip: no daily BTC spot series on FRED; CF Benchmarks BRTI
    // (Kalshi's settlement source) isn't on FRED either. The Massive-style
    // cross-check that protects oil from a frozen CL=F print doesn't apply
    // when Pyth itself is the canonical real-time feed.
    fredSeriesId: null,
    // Spot is a sub-second public quote (Swissquote since 2026-09-23); 5 min without
    // a tick means the feed is dead, not quiet. Demotes tier — see commodity-base.js
    // staleness gate.
    // This is the direct instrument the FRED cross-check above could never be
    // for BTC, since no daily BTC series exists on FRED to compare against.
    maxSpotAgeMs: 5 * 60 * 1000,
    // 15s atomic full-pass cadence (2026-06-10 BITCOIN_EDGE_STRIKE_BAND handoff).
    // Both market and burst windows run at 15s so the whole market window is
    // 15s — burst (60min pre-close) must not be slower than the market cadence.
    // The pass is one Kalshi HTTP call + two in-memory reads (Databento sidecar
    // chain, Pyth spot), so 4 Kalshi req/min is the only added network cost —
    // trivially within the public API budget, and Databento has no per-request
    // cost (streaming sidecar). Off-hours stays slow (engine pauses writes).
    snapshotIntervalMarketMs: BTC_SNAPSHOT_INTERVAL_MARKET_MS,
    // ── Intraday path history (lead-lag study — SPEED_EDGE_PROGRAM_2026-09-01) ──
    // Bitcoin was deliberately excluded from this table, and the exclusion was
    // right: it ticks at BTC_SNAPSHOT_INTERVAL_MARKET_MS (15s) against 5 min for
    // silver/gold/oil — 20x — and writes ~36 rows/snapshot, i.e. ~207,000
    // rows/day (~100 MB/day) if simply switched on. Measured 2026-08-31 against
    // commodity_edge_signals; the whole table is 58k rows / 28 MB today.
    //
    // So the band is NOT the control here. index.js captures `inBand || liveBook`,
    // and an actively-quoted BTC event has a two-sided book on many strikes, which
    // bypasses the band entirely. The control is TIME: persist at most one
    // snapshot per intradayMinIntervalMs, which also lands BTC at the same 5-min
    // resolution the other three carry — the resolution the lead-lag query's
    // lead(kalshi_yes, 6) = 30m step already assumes. Sampling faster than the
    // rest would silently change what "6 rows ahead" means.
    intradayHistory: true,
    intradayBandPct: 0.03,          // hourly BTC strikes are ~$100 apart; +/-10% is thousands
    intradayMinIntervalMs: 5 * 60 * 1000,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: BTC_SNAPSHOT_INTERVAL_MARKET_MS,
    // Strike band: persist/evaluate only strikes within ±6% of spot OR with a
    // live two-sided book (union). Drops the ~85% dead-row ladder that ±15%
    // produced on the hourly $100-spaced KXBTCD chain. Applied at persist time
    // in commodity-base.js — skipped strikes write no row at all.
    strikeBandPct: BTC_STRIKE_BAND_PCT,
    // The band's live-book arm requires a TRADEABLE book — a permanent 0.99/1.00
    // deep-ITM quote is not a trader quoting the wing, and treating it as one
    // readmitted ~90 dead strikes per snapshot, each printing an identical
    // +0.5pp. thresholds.js BTC_WING_*.
    //
    // Near-expiry guard: inside 120s of close the lognormal CDF is degenerate
    // and any edge it prints is an artifact of T → 0, not a mispricing. Rows
    // still persist (99.98% of bitcoin history is that slice — it is the only
    // intraday record there is) but carry quality_flag='near_expiry' and are
    // hard-suppressed to PASS. Bitcoin-only; the daily commodities never get
    // close enough to expiry at their cadence to need it.
    minSecondsToClose: BTC_MIN_SECONDS_TO_CLOSE,
    // WATCH tier: 3-5pp directional leans surface as confidence='watch' (not a
    // BUY). Keeps the public board alive in calm hours without faking signals.
    watchTierEnabled: true,
    // Post-spread, side-aware BUY gate (BITCOIN_EDGE_NO_SIDE_FIX_2026-06-16).
    // bitcoin-only. When true, the BUY gate charges each side its actual ask-side
    // spread off the live Kalshi book instead of comparing |edge| to one symmetric
    // threshold: YES needs chosenProb - yesAsk >= MIN_EDGE_PP; NO needs
    // yesBid - chosenProb >= minEdgePpNoSide. confidence/tier magnitude is then
    // driven off the NET side edge so spread cost shows up in the tier too. Rows
    // that clear MIN_EDGE_PP gross but fail their side's net floor go PASS/low.
    // Silver/gold/oil leave postSpreadGate unset -> byte-identical symmetric path.
    postSpreadGate: true,
    // Net of the Kalshi fee too (§1.4, 2026-08-31). The spread was already
    // charged; a fee peaking at 1.75c on a 50c contract is most of a thin edge,
    // so a tier computed without it was never a claim about money. Published
    // counts fall by design — that is the point, and it is recorded in
    // tool_changes for each of the four surfaces.
    chargeFees: true,
    minEdgePpNoSide: 0.1, // NO-side post-spread floor (moot while noSideEnabled=false)
    // NO side OFF (2026-07-27): the NO side is where the model error pools.
    // Live: post-7/21 NO picks went 1-for-15; every bot NO fill 7/24+7/27
    // lost 100%. Replay: kept-NO hit <=14% under EVERY mu variant including
    // v2 — there is no lambda that rescues it. Re-enable only with a fresh
    // calibration study showing NO-side edge is real (see cutover handoff).
    //
    // ⚠️ pmp-btc-bot NO LONGER DEPENDS ON THIS (2026-08-25). Setting this false on
    // 2026-07-27 silently disabled a trading structure in a different service: the
    // bot read its tradeable side from `direction`, so it could not build a NO leg,
    // so its pairing engine formed ZERO pairs for 11 days after shipping. The bot
    // now derives both sides locally from the book (pmp-btc-bot src/strategy.js
    // deriveSide()) and treats every NO leg as hedge-only. Do NOT flip this to true
    // believing it is how execution gets its NO side — it is not, and flipping it
    // would republish outright BUY NO on /tools/bitcoin-edge, where the NO record
    // is still unproven and exactly what this flag was set false to stop.
    noSideEnabled: false,
    // OFF-RECORD NO evidence (2026-10-24, prediction-marketspicks
    // handoffs/TOOL_RULES_AUDIT_2026-10-24.md §1.2). With noSideEnabled=false the
    // current model's NO side can never be re-tested. This logs the first NO
    // crossing per event-day that would have cleared the published gates (NO net
    // ≥5pp — 10pp rows tagged clears_no_floor — gross ≥7pp, ≥10 min to close,
    // cost ≥40¢, clean quality_flag) to commodity_longshot_shadow (reason
    // 'no_side'). It never sets direction, never mints, never alerts, never
    // reaches the copy bot. Decide the NO side from that ledger at n≥100.
    noSideShadow: true,
    // Discord + edge_alerts post the MINTED tool_picks row and nothing else, so
    // "what we posted" and "what we graded" are one set (2026-09-22: 23 of 48
    // graded picks since 09-09 were never alerted). Delivery only — no gate.
    alertOnPickOnly: true,
    // YES-side favorite floor (TOOL_RECALIBRATION_ROUND2_2026-07-21). YES BUYs at
    // yesAsk >= yesFavoritePrice must clear minEdgePpYesFavorite (10pp) instead of
    // the 5pp mid-band floor — the 85-92c model-saturation artifact (model 89.8%
    // vs realized 75.7%, n=37). YES BUYs under 15c are suppressed outright (longshot).
    yesFavoritePrice: 0.70,
    minEdgePpYesFavorite: 0.10,
    yesFavoriteEnabled: true, // kill switch: set false to revert to the symmetric YES floor without a redeploy
    // OPRA closes at 4pm ET. IBIT chain stops updating overnight even
    // though BTC spot keeps moving on 24/7 venues — running edge math
    // against a frozen IV smile + a moving Pyth spot would surface
    // basis-mismatch artifacts, not real edges. Burst window (60min
    // pre-close) still fires so the engine captures the final hour of
    // pre-settlement action. Pairs with requiredOffHours:false on the
    // databento_ibit readiness gate.
    pauseSnapshotsOffHours: true,
    // TWAP-aware probability model + Pyth-tick-grounded σ/μ (final form,
    // 2026-05-22). Two compounding fixes layered on top of standard BS:
    //
    //   1. Settlement is an average, not a point. probAboveTwap integrates
    //      the geometric-average variance σ²(T - 2τ/3) and drift period
    //      (T - τ/2). Tiny correction at τ << T but non-zero, and the
    //      math collapses gracefully near the averaging window instead of
    //      blowing up.
    //   2. σ and μ come from a 15-min Pyth tick buffer
    //      (src/engine/short-horizon-vol.js) — not from the IBIT IV smile
    //      (calibrated to weekly+ expiries; under-represents BTC's sub-hour
    //      realized vol by 2-3×) and not from the 60-day annualized drift
    //      (too slow to see intra-hour momentum). When the buffer is cold
    //      (first ~5 min after a Fly redeploy), the engine falls back to
    //      σ × shortHorizonVolScale and tags rows quality_flag='cold_buffer'.
    twapWindowSeconds: 60,
    useShortHorizonRv: true,
    shortHorizonLookbackMin: 15,
    shortHorizonVolScale: 3.5,        // cold-buffer fallback only
    shortHorizonVolCapHours: 1,
    // Graduated tier ceiling by minutes-to-close. Encodes calibration
    // realism: even with a better σ + μ, the engine's binary prob is less
    // reliable than Kalshi's order-flow-aware price as T shrinks. STRONG
    // requires ≥30min, MODERATE requires ≥10min, SPECULATIVE requires
    // ≥2min. Inside the 2-min averaging window, every row goes PASS with
    // quality_flag='twap_settle_window'. Replaces the old hard
    // minMinutesToClose guard.
    tierCeilingByMinutes: { STRONG: 30, MODERATE: 10, SPECULATIVE: 2 },
    // Event-level Spearman correlation between engine prob and Kalshi
    // prob across strikes. corr < 0.5 suppresses every row in the event;
    // 0.5 ≤ corr < 0.7 demotes each tier one notch. Catches "the engine's
    // surface doesn't even look like the market's" — fundamental model
    // failure for the event, not a tradeable edge.
    smileKalshiCorrCheck: true,
    // Restrict snapshots to the 7 hourly settles per weekday (10 AM through
    // 4 PM ET) covered by a live IBIT options chain. KXBTCD event tickers
    // encode the ET wallclock hour as the trailing 2 digits (DST-safe by
    // construction — Kalshi always emits ET wallclock, not UTC). The other
    // 17 daily settles + all weekend settles fall outside US equity-options
    // hours where the model has no honest IV input on the comparison side.
    // Aligns the engine with the public surface (article + tool page) that
    // ships only these 7 settles. Added 2026-05-16 after Kalshi API revealed
    // KXBTCD is hourly, not twice-daily as Phase 4 originally assumed.
    // `events.filter(filter)` passes (ev, index): the filter reads the clock itself.
    eventFilter: (ev) => bitcoinEventFilter(ev, { afterHoursEnabled: COMMODITIES.bitcoin.afterHours.enabled === true }),
    // After hours (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09 B1): a price-action read on every
    // other hourly settle — evenings, nights, weekends, market holidays, half-day afternoons. No options input
    // (σ = α·15-min realized + (1−α)·20-day realized), WATCH only, graded on its own track. Shipped off in B1;
    // ON since B4 (Benny's go, 2026-12-09) — dark: rows are written, nothing public reads them until B5.
    // Kill switch: set false and redeploy; the daytime engine is byte-for-byte unchanged either way.
    afterHours: { enabled: true, snapshotIntervalMs: 60_000, intradayMinIntervalMs: 15 * 60_000 },
  },
  spx: {
    commodity: 'spx',
    // KXINXU = S&P 500 above/below — HOURLY strike-event contracts settling
    // at the top of every hour 9:30 AM–4 PM ET (7 settles/weekday: H1000
    // through H1600). Underlying is the .INX cash index; per the Kalshi
    // contract terms PDF (kalshi-public-docs.s3.../INX.pdf, verified
    // 2026-05-21) the Source Agency is Kalshi itself, so no S&P DJI license
    // is required to trade or analyze. Strikes are floor_strike numerics
    // at $25-wide increments (~60 strikes/event, 6600–8075 in current
    // regime). 24h volume on a single event around 26k contracts as of
    // 2026-05-21 — second-highest non-crypto Kalshi series after KXBTCD.
    seriesTicker: 'KXINXU',
    // Intraday path history — 5-min cadence like the metals, so no decimation
    // needed. See commodities.bitcoin.intradayHistory for why BTC differs.
    intradayHistory: true,
    intradayBandPct: 0.10,
    // SPY ETF — by 10× the most liquid OPRA-listed equity options chain.
    // Must add `SPY` to DATABENTO_SYMBOLS Fly secret BEFORE flipping
    // enabled:true (handoffs/SP500_EDGE_ENGINE_2026-05-21.md §Phase 0).
    underlyingEtf: 'SPY',
    // Pyth Equity.US.SPY/USD regular-session feed. Schedule (Hermes
    // attribute) is exactly 0930-1600 ET — drops out off-hours by design,
    // which lines up with KXINXU's locked trading window. We deliberately
    // skip the .PRE/.POST/.ON session-gated variants because the contract
    // doesn't trade outside RTH. SPY-ETF vs .INX-cash basis (~3-5bp)
    // auto-handled by commodity-base.js's `ratio = etfPrice / spotPrice`
    // — same mechanism that bridges Pyth BTC/USD to IBIT strikes.
    pythSymbol: 'SPY/USD',
    spotUnit: 'index pts',
    spotLabel: 'Pyth SPY/USD (S&P 500 ETF)',
    enabled: false, // FLIP TRUE after Phase 0 Databento SPY soak passes
    // FRED Phase 5: S&P 500 daily close. EOD only — catches Pyth/Databento
    // staleness at the next-morning open the same way DCOILWTICO protects
    // the WTI engine.
    fredSeriesId: 'SP500',
    snapshotIntervalMarketMs: SNAPSHOT_INTERVAL_MARKET_MS,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: SNAPSHOT_INTERVAL_EXPIRATION_MS,
    // OPRA closes 4pm ET, .INX cash session closes 4pm ET, Pyth SPY/USD
    // regular-session feed drops out at 4pm ET — all three feeds converge
    // on the same window with no basis-mismatch risk (unlike Bitcoin where
    // Pyth keeps moving overnight while IBIT chain freezes). Keep pause
    // so we don't upsert stale rows on weekends.
    pauseSnapshotsOffHours: true,
    // Restrict snapshots to the 7 hourly settles 10am–4pm ET. KXINXU event
    // tickers encode the ET wallclock hour as `H1000` through `H1600` (e.g.
    // KXINXU-26MAY21H1600). Out-of-hours phantom events get filtered out
    // defensively. Mirrors the BTC eventFilter pattern in commodities.bitcoin.
    eventFilter: (ev) => {
      const m = String(ev.event_ticker).match(/H(\d{4})$/);
      if (!m) return false;
      const hour = Number(m[1].slice(0, 2));
      return hour >= 10 && hour <= 16;
    },
    // SPY trailing 12-month dividend yield ~1.3% (2026-Q1). Matters for the
    // risk-neutral drift on sub-hour expiries; commodity-base.js reads this
    // via `config.dividendYield ?? DIVIDEND_YIELD` so silver/gold/oil/bitcoin
    // keep the global 0.0 default.
    dividendYield: 0.013,
  },
  copper: {
    commodity: 'copper',
    seriesTicker: 'KXCOPPERMON',
    // Intraday path history. NOTE: `enabled: false` below, so this is inert
    // until a copper spot feed is wired — set now so turning copper on does not
    // silently start it without price-path history.
    intradayHistory: true,
    intradayBandPct: 0.10,
    underlyingEtf: 'CPER',
    pythSymbol: 'XCU/USD',
    spotUnit: '$/lb',
    spotLabel: 'Pyth XCU/USD (unverified)',
    enabled: false, // flip true once a copper spot feed is wired
    // FRED skip: same constraint as silver — no daily FRED copper series.
    fredSeriesId: null,
    // Spot is a sub-second public quote (Swissquote since 2026-09-23); 5 min without
    // a tick means the feed is dead, not quiet. Demotes tier — see commodity-base.js
    // staleness gate.
    maxSpotAgeMs: 5 * 60 * 1000,
    snapshotIntervalMarketMs: SNAPSHOT_INTERVAL_MARKET_MS,
    snapshotIntervalOffMs: SNAPSHOT_INTERVAL_OFF_MS,
    snapshotIntervalExpirationMs: SNAPSHOT_INTERVAL_EXPIRATION_MS,
  },
};

export function getCommodityConfig(name) {
  const c = COMMODITIES[name];
  if (!c) throw new Error(`unknown commodity: ${name}`);
  return c;
}

export function listEnabledCommodities() {
  return Object.values(COMMODITIES).filter((c) => c.enabled);
}

export function listAllCommodities() {
  return Object.values(COMMODITIES);
}
