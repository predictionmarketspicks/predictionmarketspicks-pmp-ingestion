// Liquidation-odds track record (site PERP_LIQUIDATION_ODDS U5) + the paper lane (U6).
//
// Every 15 minutes IN SESSION, one row per options parent × side × leverage {2, 5, 10, max} × horizon {24h, 7d}
// into perp_liq_odds_log — a fixed grid, never per user request. For BTC, one more row per side × leverage at the
// Kalshi one-touch contract nearest the liquidation level, priced to THAT contract's strike and close, so U6 compares
// like with like. Gold/silver ladders settle on a close, not a touch: excluded. Index perps have no ladder.
//
// Why the engine and not a Supabase edge function (the handoff's U5 scope): the engine already holds the chain, the
// calibration cache and a service-role writer, so the sampler needs no LIQ_ODDS_SECRET outside Fly and no HTTP hop.
//
// U6 paper lane (`tool_slug = 'liq-touch-gap-test'`): where the CALIBRATED odds and the matched one-touch contract
// differ by ≥ 8 pp, one paper pick on the cheap side, first qualifying snapshot per contract per ET day. No Discord,
// no PLAY, actionable_at_pick = false, never on a public page. Nothing fires until a parent's calibration is active.
// ⛔ Rows hold derived values only (odds, barrier, the perp mark, Kalshi's own contract price) — no option quote.
import { getClient } from '../delivery/supabase.js';
import { getChain } from '../feeds/options-provider.js';
import { KALSHI_API_BASE } from '../feeds/kalshi-auth.js';
import { computeLiqOdds, LIQ_ODDS_UNDERLYINGS } from './liq-odds.js';
import { calibrationFor } from './liq-odds-service.js';
import { isSessionOpen, sessionDate } from './market-calendar.js';

const PERP_TICKERS = {
  btc: 'KXBTCPERP',
  gold: 'KXGOLDPERP',
  silver: 'KXSILVERPERP',
  'us-500': 'KXUS500PERP',
  'us-tech-100': 'KXUSTECH100PERP',
  'us-2000': 'KXUS2000PERP',
};
// Touch ladders only (gold/silver monthly settle on a close).
const TOUCH_LADDERS = { btc: { long: 'KXBTCMINMON', short: 'KXBTCMAXMON' } };
const HORIZONS = [
  ['24h', 86_400],
  ['7d', 7 * 86_400],
];
const MM_CALIBRATION = 1.15; // lib/perps/math.ts
export const GAP_PP = 8;
export const PAPER_SLUG = 'liq-touch-gap-test';

async function kalshiJson(path) {
  const res = await fetch(`${KALSHI_API_BASE}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`kalshi ${path} ${res.status}`);
  return res.json();
}

const num = (v) => {
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/** Perp mark (per coin/unit, price ÷ contract_size), $1k max leverage per side, IM multiplier. */
export async function loadPerpParams() {
  const [mk, risk] = await Promise.all([kalshiJson('/margin/markets?limit=500'), kalshiJson('/margin/risk_parameters')]);
  const out = {};
  for (const [asset, ticker] of Object.entries(PERP_TICKERS)) {
    const m = (mk.markets || []).find((x) => x.ticker === ticker);
    const size = num(m?.contract_size) ?? 1;
    const raw = num(m?.liquidation_mark_price?.price) ?? num(m?.reference_price?.price) ?? num(m?.price);
    const longLev = num(m?.long_leverage_estimates?.['1000']);
    const shortLev = num(m?.short_leverage_estimates?.['1000']);
    const im = num(risk?.initial_margin_multiplier?.[ticker]) ?? 1.3;
    if (!raw || !(size > 0) || !longLev || !shortLev) continue;
    out[asset] = { mark: raw / size, maxLev: { long: longLev, short: shortLev }, im };
  }
  return out;
}

export function leverages(maxLev) {
  return [...[2, 5, 10].filter((l) => l < maxLev), Math.floor(maxLev * 10) / 10];
}

export function barrierPct(side, lev, maxLev, im) {
  const mmr = MM_CALIBRATION / (maxLev * im);
  return Math.log(side === 'long' ? (1 - 1 / lev) / (1 - mmr) : (1 + 1 / lev) / (1 + mmr));
}

/** Open touch-ladder rungs: { ticker, strike, closeMs, yesBid, yesAsk } (prices as fractions). */
async function loadLadder(series) {
  const j = await kalshiJson(`/markets?series_ticker=${series}&status=open&limit=200`);
  return (j.markets || [])
    .map((m) => ({
      ticker: m.ticker,
      title: m.title || m.ticker,
      strike: num(m.strike_type === 'less' ? m.cap_strike : m.floor_strike),
      closeMs: Date.parse(m.close_time),
      yesBid: num(m.yes_bid_dollars),
      yesAsk: num(m.yes_ask_dollars),
    }))
    .filter((r) => r.strike > 0 && Number.isFinite(r.closeMs));
}

/** Nearest rung on the covering side of the liquidation price (long: strike ≥ liq; short: strike ≤ liq). */
export function matchRung(rungs, liq, side) {
  const cover = rungs
    .filter((r) => (side === 'long' ? r.strike >= liq : r.strike <= liq))
    .sort((a, b) => (side === 'long' ? a.strike - b.strike : b.strike - a.strike));
  return cover[0] ?? null;
}

/**
 * U6 decision. Buy YES when calibrated − YES ask ≥ 8 pp; buy NO when (1 − calibrated) − NO ask ≥ 8 pp
 * (NO ask = 1 − YES bid). Returns null when neither side clears or a quote is missing.
 */
export function paperSide(pCal, yesBid, yesAsk) {
  if (!(pCal >= 0 && pCal <= 1)) return null;
  if (yesAsk > 0 && yesAsk < 1 && (pCal - yesAsk) * 100 >= GAP_PP) {
    return { side: 'YES', price: yesAsk, prob: pCal, edgePp: (pCal - yesAsk) * 100 };
  }
  if (yesBid > 0 && yesBid < 1 && (1 - pCal - (1 - yesBid)) * 100 >= GAP_PP) {
    return { side: 'NO', price: 1 - yesBid, prob: 1 - pCal, edgePp: (yesBid - pCal) * 100 };
  }
  return null;
}

let paramsCache = { at: 0, data: null };
async function perpParams() {
  if (!paramsCache.data || Date.now() - paramsCache.at > 10 * 60_000) {
    paramsCache = { at: Date.now(), data: await loadPerpParams() };
  }
  return paramsCache.data;
}

export async function sampleOnce(now = new Date()) {
  if (!isSessionOpen(now)) return { skipped: 'closed' };
  const params = await perpParams();
  const sampledAt = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const rows = [];
  const paper = [];
  for (const [asset, parent] of Object.entries(LIQ_ODDS_UNDERLYINGS)) {
    const p = params[asset];
    if (!p) continue;
    const chain = getChain(parent);
    const calibration = calibrationFor(parent);
    const ladders = TOUCH_LADDERS[asset]
      ? {
          long: await loadLadder(TOUCH_LADDERS[asset].long).catch(() => []),
          short: await loadLadder(TOUCH_LADDERS[asset].short).catch(() => []),
        }
      : null;
    for (const side of ['long', 'short']) {
      const maxLev = p.maxLev[side];
      for (const lev of leverages(maxLev)) {
        const b = barrierPct(side, lev, maxLev, p.im);
        for (const [label, hs] of HORIZONS) {
          const r = computeLiqOdds({ asset, barrierPct: b, horizonS: hs, now, chain, calibration });
          if (r.status === 'closed') continue;
          rows.push(row(sampledAt, asset, parent, side, lev, label, hs, b, p.mark, r));
        }
        const rung = ladders ? matchRung(ladders[side], p.mark * Math.exp(b), side) : null;
        if (rung && rung.closeMs > now.getTime() + 3_600_000) {
          const hs = Math.round((rung.closeMs - now.getTime()) / 1000);
          const bk = Math.log(rung.strike / p.mark);
          const r = computeLiqOdds({ asset, barrierPct: bk, horizonS: hs, now, chain, calibration });
          if (r.status !== 'closed') {
            const mid = rung.yesBid != null && rung.yesAsk != null ? ((rung.yesBid + rung.yesAsk) / 2) * 100 : null;
            rows.push({
              ...row(sampledAt, asset, parent, side, lev, 'kalshi_close', hs, bk, p.mark, r),
              kalshi_touch_ticker: rung.ticker,
              kalshi_touch_cents: mid,
            });
            const pick = r.status === 'open' ? paperSide(r.p_calibrated, rung.yesBid, rung.yesAsk) : null;
            if (pick) paper.push({ rung, pick, side, lev });
          }
        }
      }
    }
  }
  const db = getClient();
  if (rows.length) {
    const { error } = await db
      .from('perp_liq_odds_log')
      .upsert(rows, { onConflict: 'sampled_at,asset,side,leverage,horizon_label', ignoreDuplicates: true });
    if (error) throw new Error(`perp_liq_odds_log upsert: ${error.message}`);
  }
  let picks = 0;
  for (const { rung, pick, side, lev } of paper) {
    if (await paperPickedToday(db, rung.ticker, now)) continue;
    const { error } = await db.from('tool_picks').insert({
      tool_slug: PAPER_SLUG,
      platform: 'kalshi',
      market_id: rung.ticker,
      market_title: rung.title,
      resolves_at: new Date(rung.closeMs).toISOString(),
      predicted_side: pick.side,
      predicted_prob: Number(pick.prob.toFixed(4)),
      market_price_at_pick: Number(pick.price.toFixed(4)),
      edge_pp: Number(pick.edgePp.toFixed(2)),
      confidence_tier: 1,
      actionable_at_pick: false,
      regime_tags: { lane: 'liq-touch-gap', perp_side: side, leverage: lev },
      source_table: 'perp_liq_odds_log',
      notes: 'paper lane: options-implied touch odds vs Kalshi one-touch price (PERP_LIQUIDATION_ODDS U6)',
    });
    if (!error) picks++;
  }
  return { rows: rows.length, picks };
}

async function paperPickedToday(db, ticker, now) {
  // ET midnight is 04:00Z (EDT) or 05:00Z (EST); 04:00Z is the earlier bound and no sample runs 23:00–00:00 ET.
  const dayStartEt = `${sessionDate(now)}T04:00:00Z`;
  const { data } = await db
    .from('tool_picks')
    .select('pick_id')
    .eq('tool_slug', PAPER_SLUG)
    .eq('market_id', ticker)
    .gte('picked_at', new Date(dayStartEt).toISOString())
    .limit(1);
  return (data || []).length > 0;
}

function row(sampledAt, asset, parent, side, lev, label, hs, b, mark, r) {
  return {
    sampled_at: sampledAt,
    asset,
    underlying: parent,
    side,
    leverage: lev,
    horizon_label: label,
    horizon_s: hs,
    horizon_end: new Date(Date.parse(sampledAt) + hs * 1000).toISOString(),
    barrier_pct: Number(b.toFixed(6)),
    mark,
    engine_status: r.status,
    p_touch: r.p_touch ?? null,
    p_calibrated: r.p_calibrated ?? null,
    extrapolated: r.extrapolated ?? null,
  };
}

let timer = null;
let lastSlot = null;
/** Ticks every 30 s; samples once per :00/:15/:30/:45 slot while the session is open. */
export function startLiqOddsSampler() {
  if (timer || process.env.LIQ_ODDS_SAMPLER === '0') return;
  timer = setInterval(async () => {
    const now = new Date();
    if (now.getUTCMinutes() % 15 !== 0) return;
    const slot = now.toISOString().slice(0, 16);
    if (slot === lastSlot) return;
    lastSlot = slot;
    try {
      const r = await sampleOnce(now);
      if (!r.skipped) console.log(`[liq-odds-sampler] ${slot}: ${r.rows} rows, ${r.picks} paper picks`);
    } catch (err) {
      console.warn(`[liq-odds-sampler] ${slot} failed: ${err?.message || err}`);
    }
  }, 30_000);
}
