// Liquidation-odds service wiring (site PERP_LIQUIDATION_ODDS U1): extra option parents, the calibration cache,
// and GET /internal/liq-odds. The math and every status decision live in liq-odds.js (pure, tested).
//
// SPY/QQQ/IWM were dropped as the default 2026-12-31 (site BTC_TOOLS_AUDIT U4): ~90% of the option messages, none
// ever passed calibration, and every parent's chain went stale from 12-21. LIQ_ODDS_EXTRA_PARENTS brings them back.
// Extra parents are OPTIONAL feeds: registered for /health visibility (databento_spy …) but
// never markFeedRequired, so a stale index chain can only turn liquidation odds to `stale` — it cannot turn the
// four commodity engines' readiness red.
import { timingSafeEqual } from 'node:crypto';
import { getChain, OPTIONS_PROVIDER } from '../feeds/options-provider.js';
import { polledParents, startDatabentoPoller } from '../feeds/databento.js';
import { postBotLog } from '../delivery/discord.js';
import { getClient } from '../delivery/supabase.js';
import { chainStaleReason, CHAIN_MAX_AGE_MS, computeLiqOdds, LIQ_ODDS_UNDERLYINGS } from './liq-odds.js';
import { isSessionOpen } from './market-calendar.js';

// Parents the commodity engines do NOT already poll. Override with LIQ_ODDS_EXTRA_PARENTS="SPY,QQQ".
const EXTRA_PARENTS = String(process.env.LIQ_ODDS_EXTRA_PARENTS ?? '')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

export function startLiqOddsFeeds() {
  if (OPTIONS_PROVIDER !== 'databento') return;
  const subscribed = String(process.env.DATABENTO_SYMBOLS || '')
    .split(',')
    .map((s) => s.trim().split('.')[0].toUpperCase());
  for (const parent of EXTRA_PARENTS) {
    // Only poll a parent the sidecar actually subscribes to; otherwise the poller would just log empty chains.
    if (!subscribed.includes(parent)) {
      console.warn(`[liq-odds] ${parent} not in DATABENTO_SYMBOLS — no poller, odds for it serve 'stale'`);
      continue;
    }
    startDatabentoPoller(parent);
  }
}

// --- calibration cache (U2 writes liq_odds_calibration; until then every parent is not_calibrated) ---
const CAL_REFRESH_MS = 10 * 60_000;
let calByParent = new Map();
let calLoadedAt = null;
let calError = null;

export async function refreshLiqOddsCalibration() {
  try {
    const { data, error } = await getClient()
      .from('liq_odds_calibration')
      .select('underlying, active, method, map')
      .eq('active', true);
    if (error) throw new Error(error.message);
    calByParent = new Map((data || []).map((r) => [String(r.underlying).toUpperCase(), r]));
    calLoadedAt = Date.now();
    calError = null;
  } catch (err) {
    // A missing table (before U2's migration) or a read failure means NO calibration: every parent serves
    // not_calibrated, which shows no number. Fail closed, never fall back to the raw odds.
    calByParent = new Map();
    calError = String(err?.message || err).slice(0, 200);
  }
}

let calTimer = null;
export function startLiqOddsCalibrationRefresh() {
  if (calTimer) return;
  refreshLiqOddsCalibration();
  calTimer = setInterval(refreshLiqOddsCalibration, CAL_REFRESH_MS);
}

/** The active calibration row for a parent, or null (the sampler reads the same cache the endpoint serves from). */
export function calibrationFor(parent) {
  return calByParent.get(String(parent).toUpperCase()) ?? null;
}

// --- chain freshness: /health + a #bot-logs alarm. Ages and reasons only, never a quote. ---
/** Per parent: how old its newest quote is, how old our copy is, and why it cannot price odds (null = it can). */
export function chainHealth(parents, chainOf, nowMs) {
  return Object.fromEntries(
    parents.map((p) => {
      const c = chainOf(p);
      return [p, {
        quoteAgeMs: c?.newestQuoteAt > 0 ? nowMs - c.newestQuoteAt : null,
        fetchedAgeMs: c?.fetchedAt > 0 ? nowMs - c.fetchedAt : null,
        staleReason: chainStaleReason(c, nowMs),
      }];
    }),
  );
}

export const CHAIN_LATE_ALERT_MS = 15 * 60_000;
const minutes = (ms) => Math.round(ms / 60_000);

/**
 * One message when a chain has been over 60 s old (or missing) for 15 minutes straight in session, one when all are
 * current again. The clock restarts each session, so an overnight gap is never an alarm.
 */
export function createChainLateAlarm() {
  const lateSince = new Map();
  let alarmed = false;
  return function check(health, nowMs, open) {
    if (!open) {
      lateSince.clear();
      alarmed = false;
      return null;
    }
    for (const [p, h] of Object.entries(health)) {
      if (h.quoteAgeMs == null || h.quoteAgeMs > CHAIN_MAX_AGE_MS) {
        if (!lateSince.has(p)) lateSince.set(p, nowMs);
      } else lateSince.delete(p);
    }
    const late = [...lateSince].filter(([, t]) => nowMs - t >= CHAIN_LATE_ALERT_MS);
    if (late.length && !alarmed) {
      alarmed = true;
      const what = late.map(([p, t]) => {
        const age = health[p]?.quoteAgeMs;
        return `${p} (late ${minutes(nowMs - t)} min, newest quote ${age == null ? 'none' : `${Math.round(age / 1000)}s old`})`;
      });
      return `🟥 **Options chain late** — ${what.join(' · ')}. Liquidation odds show no number while a chain is over ${CHAIN_MAX_AGE_MS / 1000}s old. Check https://pmp-ingestion.fly.dev/health → databento_queue, liqOdds.chains`;
    }
    if (!lateSince.size && alarmed) {
      alarmed = false;
      return '🟩 **Options chain recovered** — every chain is current again.';
    }
    return null;
  };
}

let chainTimer = null;
export function startChainLateAlarm() {
  if (chainTimer || OPTIONS_PROVIDER !== 'databento') return;
  const check = createChainLateAlarm();
  chainTimer = setInterval(() => {
    const now = new Date();
    const msg = check(chainHealth(polledParents(), getChain, now.getTime()), now.getTime(), isSessionOpen(now));
    if (msg) postBotLog(msg).catch(() => {});
  }, 60_000);
}

export function liqOddsStatus() {
  return {
    chains: chainHealth(polledParents(), getChain, Date.now()),
    extraParents: EXTRA_PARENTS,
    calibratedParents: [...calByParent.keys()],
    calibrationLoadedAt: calLoadedAt ? new Date(calLoadedAt).toISOString() : null,
    calibrationError: calError,
  };
}

function authorized(req) {
  const secret = process.env.LIQ_ODDS_SECRET;
  if (!secret) return false;
  const header = String(req.headers.authorization || '');
  const want = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header);
  return got.length === want.length && timingSafeEqual(got, want);
}

const HORIZON_MAX_S = 90 * 86_400;

/** GET /internal/liq-odds?asset=gold&barrier_pct=-0.087&horizon_s=604800 */
export function handleLiqOdds(req, res, url) {
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (!process.env.LIQ_ODDS_SECRET) return send(503, { error: 'not_configured' });
  if (!authorized(req)) return send(401, { error: 'unauthorized' });
  const asset = String(url.searchParams.get('asset') || '').toLowerCase();
  const barrierPct = Number(url.searchParams.get('barrier_pct'));
  const horizonS = Number(url.searchParams.get('horizon_s'));
  if (!asset || !Number.isFinite(barrierPct) || !(horizonS > 0) || horizonS > HORIZON_MAX_S) {
    return send(400, { error: 'bad_request' });
  }
  const parent = LIQ_ODDS_UNDERLYINGS[asset];
  const body = computeLiqOdds({
    asset,
    barrierPct,
    horizonS,
    now: new Date(),
    chain: parent ? getChain(parent) : null,
    calibration: parent ? calByParent.get(parent) ?? null : null,
  });
  return send(200, body);
}
