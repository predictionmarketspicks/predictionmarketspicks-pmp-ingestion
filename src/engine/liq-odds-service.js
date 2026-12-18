// Liquidation-odds service wiring (site PERP_LIQUIDATION_ODDS U1): extra option parents, the calibration cache,
// and GET /internal/liq-odds. The math and every status decision live in liq-odds.js (pure, tested).
//
// The extra parents (SPY/QQQ/IWM) are OPTIONAL feeds: registered for /health visibility (databento_spy …) but
// never markFeedRequired, so a stale index chain can only turn liquidation odds to `stale` — it cannot turn the
// four commodity engines' readiness red.
import { timingSafeEqual } from 'node:crypto';
import { getChain, OPTIONS_PROVIDER } from '../feeds/options-provider.js';
import { startDatabentoPoller } from '../feeds/databento.js';
import { getClient } from '../delivery/supabase.js';
import { computeLiqOdds, LIQ_ODDS_UNDERLYINGS } from './liq-odds.js';

// Parents the commodity engines do NOT already poll. Override with LIQ_ODDS_EXTRA_PARENTS="SPY,QQQ".
const EXTRA_PARENTS = String(process.env.LIQ_ODDS_EXTRA_PARENTS ?? 'SPY,QQQ,IWM')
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

export function liqOddsStatus() {
  return {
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
