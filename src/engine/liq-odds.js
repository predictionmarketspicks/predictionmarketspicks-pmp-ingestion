// Perp liquidation odds (site handoff PERP_LIQUIDATION_ODDS_2026-12-18, §1 + §3 + U1).
//
// The options-implied chance that a leveraged perp's mark TOUCHES its liquidation price within a horizon:
//   p_touch = 2 · Φ( −|barrier_pct| / (σ√T) )     (zero drift, continuous monitoring)
// σ is read off the per-expiry smile at the barrier's log-moneyness and interpolated across the two expiries that
// bracket the horizon in TOTAL VARIANCE (σ²T), on the engine's own year-fraction convention (options.js).
//
// ⛔ OPRA line (CLAUDE.md): σ, strikes, bids/asks/mids never leave this module. The response carries only the
// derived probability plus status fields — RESPONSE_KEYS is the whole allowed set, pinned by test.
// ⛔ No stale numbers (§1 rule 1): off-session, a chain older than 60 s, or a failed ATM sanity check returns a
// status with NO probability at all.
import { normCdf, yearFraction } from './options.js';
import { isSessionOpen, nextOpenAt } from './market-calendar.js';

export const RESPONSE_KEYS = Object.freeze([
  'status',
  'p_touch',
  'p_calibrated',
  'extrapolated',
  'as_of',
  'next_open_at',
  'reason',
]);

/** Perp asset → options parent. Only parents that passed the §2 coverage test are listed. */
export const LIQ_ODDS_UNDERLYINGS = Object.freeze({
  btc: 'IBIT',
  gold: 'GLD',
  silver: 'SLV',
  'us-500': 'SPY',
  'us-tech-100': 'QQQ',
  'us-2000': 'IWM',
});

export const CHAIN_MAX_AGE_MS = 60_000;
export const ATM_MAX_SPREAD_FRAC = 0.15;
const SECONDS_PER_YEAR = 365 * 24 * 3600;

function expiryEpochS(expirationDate) {
  const t = Date.parse(expirationDate);
  return Number.isFinite(t) ? t / 1000 : NaN;
}

/**
 * Per-expiry smiles: OTM side only (puts below spot, calls above), points sorted by log-moneyness k = ln(K/S).
 * Scoped to one expiry each, so no term-mixing.
 */
export function buildSmiles(contracts, spot, nowMs) {
  const byExpiry = new Map();
  for (const c of contracts || []) {
    if (!(c?.strike > 0) || !(c?.iv > 0) || !c.expirationDate) continue;
    const otm = c.contractType === 'put' ? c.strike <= spot : c.contractType === 'call' ? c.strike >= spot : false;
    if (!otm) continue;
    const T = yearFraction(nowMs / 1000, expiryEpochS(c.expirationDate));
    if (!(T > 0)) continue;
    const slot = byExpiry.get(c.expirationDate) || { T, points: [] };
    slot.points.push({ k: Math.log(c.strike / spot), iv: c.iv });
    byExpiry.set(c.expirationDate, slot);
  }
  const smiles = [];
  for (const [expiry, slot] of byExpiry) {
    if (slot.points.length < 2) continue;
    slot.points.sort((a, b) => a.k - b.k);
    smiles.push({ expiry, T: slot.T, points: slot.points });
  }
  return smiles.sort((a, b) => a.T - b.T);
}

/** IV at log-moneyness k on one smile; flat beyond the edge strikes (flagged). */
export function ivAt(smile, k) {
  const pts = smile.points;
  if (k <= pts[0].k) return { iv: pts[0].iv, extrapolated: k < pts[0].k };
  const last = pts[pts.length - 1];
  if (k >= last.k) return { iv: last.iv, extrapolated: k > last.k };
  for (let i = 1; i < pts.length; i++) {
    if (k <= pts[i].k) {
      const a = pts[i - 1];
      const b = pts[i];
      const w = (k - a.k) / (b.k - a.k);
      return { iv: a.iv + w * (b.iv - a.iv), extrapolated: false };
    }
  }
  return { iv: last.iv, extrapolated: true };
}

/** σ for horizon T at log-moneyness k: total-variance interpolation between the bracketing expiries. */
export function sigmaForHorizon(smiles, k, T) {
  if (!smiles.length || !(T > 0)) return null;
  let lo = null;
  let hi = null;
  for (const s of smiles) {
    if (s.T <= T) lo = s;
    if (s.T >= T && !hi) hi = s;
  }
  if (lo && hi && lo !== hi) {
    const a = ivAt(lo, k);
    const b = ivAt(hi, k);
    const wLo = a.iv * a.iv * lo.T;
    const wHi = b.iv * b.iv * hi.T;
    const w = wLo + ((T - lo.T) / (hi.T - lo.T)) * (wHi - wLo);
    return { sigma: Math.sqrt(Math.max(w, 0) / T), extrapolated: a.extrapolated || b.extrapolated };
  }
  // One side only (horizon inside the nearest expiry, or beyond the farthest): flat vol from that expiry.
  // Beyond the farthest expiry is a term extrapolation and is flagged.
  const only = lo || hi;
  const r = ivAt(only, k);
  return { sigma: r.iv, extrapolated: r.extrapolated || (!hi && T > only.T) };
}

/** Zero-drift continuous-monitoring touch probability, capped to [0, 1]. */
export function touchProbability(barrierPct, sigma, T) {
  if (!(sigma > 0) || !(T > 0) || !Number.isFinite(barrierPct)) return null;
  const p = 2 * normCdf(-Math.abs(barrierPct) / (sigma * Math.sqrt(T)));
  return Math.min(1, Math.max(0, p));
}

/** §1 rule 1c: a two-sided ATM quote with spread ≤ 15% of mid on the nearest expiry. */
export function atmSane(contracts, spot) {
  let best = null;
  for (const c of contracts || []) {
    if (!(c?.strike > 0) || !c.expirationDate) continue;
    const d = Math.abs(c.strike - spot);
    if (
      !best ||
      c.expirationDate < best.expirationDate ||
      (c.expirationDate === best.expirationDate && d < Math.abs(best.strike - spot))
    ) {
      best = c;
    }
  }
  if (!best) return false;
  const near = (contracts || []).filter(
    (c) => c.expirationDate === best.expirationDate && Math.abs(c.strike - spot) === Math.abs(best.strike - spot),
  );
  return near.some((c) => {
    if (!(c.bid > 0) || !(c.ask > 0) || c.ask < c.bid) return false;
    const mid = (c.bid + c.ask) / 2;
    return (c.ask - c.bid) / mid <= ATM_MAX_SPREAD_FRAC;
  });
}

/** Apply an active calibration map. Isotonic: piecewise-linear {x[], y[]}; Platt: {a, b} on logit(p). */
export function applyCalibration(cal, p) {
  if (!cal || p == null) return null;
  const m = cal.map || {};
  if (cal.method === 'platt' && Number.isFinite(m.a) && Number.isFinite(m.b)) {
    const q = Math.min(1 - 1e-9, Math.max(1e-9, p));
    const z = m.a * Math.log(q / (1 - q)) + m.b;
    return 1 / (1 + Math.exp(-z));
  }
  if (cal.method === 'isotonic' && Array.isArray(m.x) && Array.isArray(m.y) && m.x.length === m.y.length && m.x.length) {
    if (p <= m.x[0]) return m.y[0];
    for (let i = 1; i < m.x.length; i++) {
      if (p <= m.x[i]) {
        const w = (p - m.x[i - 1]) / (m.x[i] - m.x[i - 1] || 1);
        return m.y[i - 1] + w * (m.y[i] - m.y[i - 1]);
      }
    }
    return m.y[m.y.length - 1];
  }
  return null;
}

function pick(obj) {
  const out = {};
  for (const k of RESPONSE_KEYS) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/** Why this chain cannot price odds right now, or null when it can. The one test the odds and /health share. */
export function chainStaleReason(chain, nowMs) {
  if (!chain || !Array.isArray(chain.contracts) || !(chain.spot > 0)) return 'no_chain';
  if (!(chain.newestQuoteAt > 0) || nowMs - chain.newestQuoteAt > CHAIN_MAX_AGE_MS) return 'chain_age';
  if (!atmSane(chain.contracts, chain.spot)) return 'atm_quote';
  return null;
}

/**
 * The whole decision, pure. `chain` is getChain(parent) (contracts carry iv/bid/ask — read here, never returned),
 * `calibration` the active liq_odds_calibration row for the parent or null.
 */
export function computeLiqOdds({ asset, barrierPct, horizonS, now = new Date(), chain, calibration }) {
  const as_of = now.toISOString();
  const parent = LIQ_ODDS_UNDERLYINGS[asset];
  if (!parent) return pick({ status: 'no_options', as_of, reason: 'no_qualifying_options' });
  if (!isSessionOpen(now)) {
    return pick({ status: 'closed', as_of, next_open_at: nextOpenAt(now)?.toISOString() ?? null });
  }
  const stale = chainStaleReason(chain, now.getTime());
  if (stale) return pick({ status: 'stale', as_of, reason: stale });
  if (!Number.isFinite(barrierPct) || !(horizonS > 0)) return pick({ status: 'stale', as_of, reason: 'bad_input' });

  const T = horizonS / SECONDS_PER_YEAR;
  const smiles = buildSmiles(chain.contracts, chain.spot, now.getTime());
  const vol = sigmaForHorizon(smiles, barrierPct, T);
  const p_touch = vol ? touchProbability(barrierPct, vol.sigma, T) : null;
  if (p_touch == null) return pick({ status: 'stale', as_of, reason: 'no_smile' });

  const p_calibrated = calibration?.active ? applyCalibration(calibration, p_touch) : null;
  if (p_calibrated == null) {
    // Internal-only raw read (U5 logs it). The site route serves p_calibrated only, so a reader sees no number.
    return pick({ status: 'not_calibrated', p_touch, extrapolated: vol.extrapolated, as_of });
  }
  return pick({ status: 'open', p_touch, p_calibrated, extrapolated: vol.extrapolated, as_of });
}
