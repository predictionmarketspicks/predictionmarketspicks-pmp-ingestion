// Liquidation odds (site PERP_LIQUIDATION_ODDS_2026-12-18 U1): hours gate, staleness, key set, math.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import {
  computeLiqOdds,
  RESPONSE_KEYS,
  touchProbability,
  sigmaForHorizon,
  buildSmiles,
  applyCalibration,
} from '../src/engine/liq-odds.js';
import { isSessionOpen, nextOpenAt } from '../src/engine/market-calendar.js';

// Fri 2026-12-18, 3:59:50 PM ET (EST, UTC−5).
const OPEN_NOW = new Date('2026-12-18T20:59:50Z');
const WEEK_S = 7 * 86_400;

function chainAt(now, { ageMs = 5_000, iv = 0.2, atmBid = 1.0, atmAsk = 1.05 } = {}) {
  const contracts = [];
  for (const exp of ['2026-12-21', '2026-12-31']) {
    for (let k = 80; k <= 120; k += 5) {
      for (const type of ['put', 'call']) {
        const atm = k === 100;
        contracts.push({
          contractType: type,
          strike: k,
          expirationDate: exp,
          iv,
          bid: atm ? atmBid : 0.5,
          ask: atm ? atmAsk : 0.55,
        });
      }
    }
  }
  return { spot: 100, newestQuoteAt: now.getTime() - ageMs, contracts };
}

const ACTIVE_CAL = { underlying: 'GLD', active: true, method: 'platt', map: { a: 1, b: 0 } }; // identity

function keysOk(body) {
  for (const k of Object.keys(body)) expect(RESPONSE_KEYS).toContain(k);
}

describe('liq-odds hours gate (§1 rule 1a)', () => {
  it('open at 15:59:50 ET with a fresh chain and an active calibration', () => {
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW), calibration: ACTIVE_CAL });
    expect(r.status).toBe('open');
    expect(r.p_calibrated).toBeGreaterThan(0);
    keysOk(r);
  });

  it('closed at 16:00:05 ET — no probability, next open Monday 9:30 ET', () => {
    const now = new Date('2026-12-18T21:00:05Z');
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now, chain: chainAt(now), calibration: ACTIVE_CAL });
    expect(r.status).toBe('closed');
    expect(r.p_touch).toBeUndefined();
    expect(r.p_calibrated).toBeUndefined();
    expect(r.next_open_at).toBe('2026-12-21T14:30:00.000Z');
    keysOk(r);
  });

  it('closed on a Saturday', () => {
    const now = new Date('2026-12-19T16:00:00Z');
    const r = computeLiqOdds({ asset: 'btc', barrierPct: -0.05, horizonS: WEEK_S, now, chain: chainAt(now), calibration: ACTIVE_CAL });
    expect(r.status).toBe('closed');
    expect(Object.keys(r).some((k) => k.startsWith('p_'))).toBe(false);
  });

  it('early close: Christmas Eve 13:00:05 ET is closed, next open Mon Dec 28', () => {
    const now = new Date('2026-12-24T18:00:05Z');
    expect(isSessionOpen(new Date('2026-12-24T17:59:50Z'))).toBe(true);
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now, chain: chainAt(now), calibration: ACTIVE_CAL });
    expect(r.status).toBe('closed');
    expect(r.next_open_at).toBe('2026-12-28T14:30:00.000Z');
  });

  it('holiday (Christmas) is closed; next open skips it', () => {
    expect(isSessionOpen(new Date('2026-12-25T16:00:00Z'))).toBe(false);
    expect(nextOpenAt(new Date('2026-12-25T16:00:00Z')).toISOString()).toBe('2026-12-28T14:30:00.000Z');
  });
});

describe('liq-odds staleness + sanity (§1 rule 1b/1c)', () => {
  it('a 61 s old chain is stale — no probability', () => {
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW, { ageMs: 61_000 }), calibration: ACTIVE_CAL });
    expect(r.status).toBe('stale');
    expect(r.p_touch).toBeUndefined();
  });

  it('a 60 s old chain still serves', () => {
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW, { ageMs: 60_000 }), calibration: ACTIVE_CAL });
    expect(r.status).toBe('open');
  });

  it('ATM spread over 15% of mid is stale', () => {
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW, { atmBid: 1.0, atmAsk: 1.3 }), calibration: ACTIVE_CAL });
    expect(r.status).toBe('stale');
  });

  it('no chain is stale; an asset without a qualifying parent is no_options', () => {
    expect(computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: null }).status).toBe('stale');
    const r = computeLiqOdds({ asset: 'doge', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW) });
    expect(r.status).toBe('no_options');
    expect(r.p_touch).toBeUndefined();
  });

  it('no active calibration → not_calibrated, never a p_calibrated', () => {
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW), calibration: null });
    expect(r.status).toBe('not_calibrated');
    expect(r.p_calibrated).toBeUndefined();
  });
});

describe('liq-odds response never carries σ, strikes or prices (OPRA line)', () => {
  it('every key of every status is in RESPONSE_KEYS, and that set is exactly the spec', () => {
    expect([...RESPONSE_KEYS].sort()).toEqual(
      ['as_of', 'extrapolated', 'next_open_at', 'p_calibrated', 'p_touch', 'reason', 'status'].sort(),
    );
    const cases = [
      computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW), calibration: ACTIVE_CAL }),
      computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW) }),
      computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: new Date('2026-12-19T16:00:00Z'), chain: null }),
      computeLiqOdds({ asset: 'eth', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: null }),
    ];
    for (const c of cases) {
      keysOk(c);
      expect(JSON.stringify(c)).not.toMatch(/sigma|iv|strike|bid|ask|mid/i);
    }
  });
});

describe('liq-odds math (§3)', () => {
  it('p_touch matches the hand-computed 2·Φ(−|b|/(σ√T)) within 1e-6', () => {
    // b = −5%, σ = 20%, T = 7/365 → erfc(x/√2) computed independently: 0.07103552624194553
    expect(Math.abs(touchProbability(-0.05, 0.2, 7 / 365) - 0.07103552624194553)).toBeLessThan(1e-6);
    const r = computeLiqOdds({ asset: 'gold', barrierPct: -0.05, horizonS: WEEK_S, now: OPEN_NOW, chain: chainAt(OPEN_NOW), calibration: ACTIVE_CAL });
    expect(Math.abs(r.p_touch - 0.07103552624194553)).toBeLessThan(1e-6);
  });

  it('caps to [0, 1]', () => {
    expect(touchProbability(0, 0.2, 1)).toBe(1);
    expect(touchProbability(-5, 0.2, 1 / 365)).toBeGreaterThanOrEqual(0);
  });

  it('interpolates in total variance between the bracketing expiries', () => {
    const smiles = [
      { expiry: 'a', T: 0.01, points: [{ k: -1, iv: 0.2 }, { k: 1, iv: 0.2 }] },
      { expiry: 'b', T: 0.03, points: [{ k: -1, iv: 0.4 }, { k: 1, iv: 0.4 }] },
    ];
    const { sigma } = sigmaForHorizon(smiles, 0, 0.02);
    const w = 0.2 ** 2 * 0.01 + 0.5 * (0.4 ** 2 * 0.03 - 0.2 ** 2 * 0.01);
    expect(Math.abs(sigma - Math.sqrt(w / 0.02))).toBeLessThan(1e-12);
  });

  it('flags extrapolation beyond the strike window and beyond the farthest expiry', () => {
    const smiles = buildSmiles(chainAt(OPEN_NOW).contracts, 100, OPEN_NOW.getTime());
    expect(sigmaForHorizon(smiles, -0.5, 7 / 365).extrapolated).toBe(true); // K = 60.7, below the 80 edge
    expect(sigmaForHorizon(smiles, -0.05, 30 / 365).extrapolated).toBe(true); // 30 d past the Dec 31 expiry
    expect(sigmaForHorizon(smiles, -0.05, 7 / 365).extrapolated).toBe(false);
  });

  it('applies isotonic and platt maps', () => {
    expect(applyCalibration({ method: 'isotonic', map: { x: [0, 1], y: [0, 0.5] } }, 0.4)).toBeCloseTo(0.2, 12);
    expect(applyCalibration({ method: 'platt', map: { a: 1, b: 0 } }, 0.3)).toBeCloseTo(0.3, 9);
    expect(applyCalibration({ method: 'platt', map: {} }, 0.3)).toBeNull();
  });
});

describe('calendar files are the site’s (parity)', () => {
  const site = new URL('../../prediction-marketspicks/lib/tools/', import.meta.url);
  for (const f of ['nyse-holidays.json', 'nyse-early-closes.json']) {
    it.skipIf(!existsSync(new URL(f, site)))(`${f} matches the site copy byte for byte`, () => {
      expect(readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8')).toBe(readFileSync(new URL(f, site), 'utf8'));
    });
  }
});

describe('parity spot skips expiries already past (same-day expiry)', () => {
  it('a tight same-day pair no longer blocks the spot', async () => {
    const { __test__ } = await import('../src/feeds/databento.js');
    const now = Date.parse('2026-12-17T15:00:00Z');
    const raw = [
      // same-day expiry: tightest book, but T ≤ 0
      { strike: 600, expiration: '2026-12-17', contract_type: 'call', bid: 5.0, ask: 5.01 },
      { strike: 600, expiration: '2026-12-17', contract_type: 'put', bid: 1.0, ask: 1.01 },
      // next expiry: wider, valid
      { strike: 600, expiration: '2026-12-19', contract_type: 'call', bid: 6.0, ask: 6.2 },
      { strike: 600, expiration: '2026-12-19', contract_type: 'put', bid: 2.0, ask: 2.2 },
    ];
    const s = __test__.deriveEtfSpotByParity(raw, now);
    expect(s).toBeGreaterThan(603);
    expect(s).toBeLessThan(605);
  });
});

describe('U5/U6 sampler pieces', () => {
  it('leverage grid and barriers', async () => {
    const m = await import('../src/engine/liq-odds-sampler.js');
    expect(m.leverages(4.91)).toEqual([2, 4.9]);
    expect(m.leverages(15.92)).toEqual([2, 5, 10, 15.9]);
    // gold 10x long: mmr = 1.15/(15.92·1.3) → liq ≈ 4.8% below
    expect(m.barrierPct('long', 10, 15.92, 1.3)).toBeCloseTo(-0.0482, 3);
    expect(m.barrierPct('short', 10, 15.92, 1.3)).toBeGreaterThan(0);
  });

  it('matches the covering rung nearest the liquidation price', async () => {
    const { matchRung } = await import('../src/engine/liq-odds-sampler.js');
    const rungs = [{ strike: 40000 }, { strike: 42000 }, { strike: 44000 }];
    expect(matchRung(rungs, 41000, 'long').strike).toBe(42000);
    expect(matchRung(rungs, 43000, 'short').strike).toBe(42000);
    expect(matchRung(rungs, 45000, 'long')).toBeNull();
  });

  it('paper side: ≥ 8 pp gap on the cheap side only', async () => {
    const { paperSide } = await import('../src/engine/liq-odds-sampler.js');
    expect(paperSide(0.4, 0.28, 0.3)).toMatchObject({ side: 'YES', price: 0.3 });
    expect(paperSide(0.2, 0.3, 0.32)).toMatchObject({ side: 'NO' });
    expect(paperSide(0.2, 0.3, 0.32).price).toBeCloseTo(0.7, 9);
    expect(paperSide(0.35, 0.3, 0.32)).toBeNull();
    expect(paperSide(0.5, null, null)).toBeNull();
  });
});
