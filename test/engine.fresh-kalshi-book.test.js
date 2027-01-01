// EDGE_STALE_KALSHI_PRICE_AND_WEEKLY_CHECK_2026-12-31 Q1 (site repo): the re-pulled Kalshi
// book is the price. A websocket cache holding an older quote must never replace it, and
// quote_age_seconds is the age of the book that was priced.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const NOW = new Date('2026-10-23T18:00:00Z');
const MIN = 60_000;

// The lagging socket cache: 62/63 on every strike, stamped 92 minutes ago.
vi.mock('../src/feeds/kalshi.js', () => ({
  getQuote: () => ({ yesBid: 0.62, yesAsk: 0.63, price: 0.62, openInt: 5, ts: Date.parse('2026-10-23T18:00:00Z') - 92 * 60_000 }),
}));
vi.mock('../src/feeds/pyth.js', () => ({
  WTI_FRONT_MONTH_SYMBOL: 'WTI',
  getPrice: (sym) => ({ price: sym === 'XAU/USD' ? 4100 : sym === 'XAG/USD' ? 48.5 : 62.3, source: `pyth_${sym}`, publishTimeMs: null }),
}));
vi.mock('../src/feeds/options-provider.js', () => {
  const chainFor = (etf) => {
    const s = { GLD: 377.2, SLV: 44.1, USO: 76.4, IBIT: 62.5 }[etf];
    const contracts = [];
    for (let i = -8; i <= 8; i++) {
      const strike = Math.round(s * (1 + i * 0.01) * 2) / 2;
      const iv = 0.22 + Math.abs(i) * 0.004 + (etf === 'SLV' ? 0.15 : etf === 'IBIT' ? 0.25 : etf === 'USO' ? 0.12 : 0);
      for (const contractType of ['call', 'put']) {
        contracts.push({ strike, iv, contractType, volume24h: 500, openInterest: 2000, delta: contractType === 'call' ? 0.5 : -0.5, gamma: 0.01, underlyingPrice: s });
      }
    }
    return { contracts };
  };
  return { getChain: (etf) => chainFor(etf), fetchPrevClose: async () => null };
});
vi.mock('../src/engine/drift.js', () => ({ estimateDrift: async () => ({ mu: 0.05, source: 'test', confidence: 'low' }) }));
vi.mock('../src/engine/vol.js', () => ({
  warmVolCache: async () => {},
  estimateVol: (iv) => ({ sigma_blend: iv * 0.95, sigma_iv: iv, sigma_rv20: iv * 0.9, source: 'test_blend' }),
}));
vi.mock('../src/engine/short-horizon-vol.js', () => ({
  getShortHorizonStats: () => ({ sigma_annual: 0.45, mu_annual: 0, mu_annual_raw: 0, nTicks: 300, lookbackActualMin: 15, source: 'test' }),
}));
vi.mock('../src/engine/metals-15m.js', () => ({ getMetals15mReference: () => null }));
vi.mock('../src/feeds/brti-spot.js', () => ({ getBrtiSpot: () => ({ price: 110000, source: 'basket', publishTimeMs: null }) }));
vi.mock('../src/feeds/btc-spot.js', () => ({
  getBtcSpot: () => ({ ref: { price: 110000, source: 'basket', publishTimeMs: null }, pub: { price: 110000 }, refSource: 'basket', pubSource: 'basket', refAgeS: 1 }),
}));
vi.mock('../src/feeds/yahoo-oil.js', () => ({ getOilSpot: () => ({ price: 62.3, source: 'yahoo_cl', publishTimeMs: null }), getContractSpot: async () => ({ price: 62.3, symbol: 'CLZ26.NYM' }) }));
vi.mock('../src/feeds/uso-synthetic.js', () => ({ synthesizeWtiSpot: async () => null }));
vi.mock('../src/feeds/fred.js', () => ({ getFredDailyClose: async () => null }));
vi.mock('../src/feeds/kalshi-series.js', () => ({ getActiveSettleContract: async () => ({ yyyymm: '202612', contract: 'CLZ26' }) }));
vi.mock('../src/feeds/massive.js', () => ({ isOptionsMarketOpen: () => true }));
vi.mock('../src/feeds/kalshi-event.js', () => ({
  fetchEvent: async () => null,
  getNextEvent: async () => null,
  refetchEventMarkets: async () => globalThis.__refetch(),
}));
vi.mock('../src/observability/health.js', () => ({ recordGuardRejection: async () => {}, recordGuardOk: async () => {} }));
vi.mock('../src/delivery/discord.js', () => ({ postBotLog: async () => {} }));
vi.mock('../src/delivery/supabase.js', () => ({ getClient: () => { throw new Error('no db in tests'); } }));


const SPOT = { gold: 4100, silver: 48.5, oil: 62.3, bitcoin: 110000 };
const STEP = { gold: 10, silver: 0.25, oil: 0.5, bitcoin: 250 };
function book(c, yesBid, yesAsk) {
  return Array.from({ length: 9 }, (_, i) => {
    const k = SPOT[c] + (i - 4) * STEP[c];
    return { ticker: `T-${c}-${k}`, floorStrike: k, yesBid, yesAsk, lastPrice: yesBid, volume24h: 400, openInterest: 900 };
  });
}
// The discovery book (event.markets) is 62/63 too; only the re-pull carries 81/82.
const eventAt = (c, fetchedAtMs) => ({ eventTicker: `EV-${c}`, closeTime: '2026-10-23T21:00:00Z', markets: book(c, 0.62, 0.63), fetchedAtMs });

async function snapFor(c, fetchedAtMs = NOW.getTime() - 20 * MIN) {
  const { computeSnapshot } = await import('../src/engine/commodity-base.js');
  const { COMMODITIES } = await import('../src/engine/commodities.js');
  return computeSnapshot(COMMODITIES[c], eventAt(c, fetchedAtMs), { now: NOW });
}

describe('the re-pulled Kalshi book is the price', () => {
  beforeEach(() => { globalThis.__refetch = () => { throw new Error('unset'); }; });

  for (const c of ['gold', 'silver', 'oil', 'bitcoin']) {
    it(`${c}: socket cache 62/63, re-pulled book 81/82 → every row priced 81/82, age of the re-pull`, async () => {
      globalThis.__refetch = async () => ({ markets: book(c, 0.81, 0.82), fetchedAtMs: NOW.getTime() - 2_000 });
      const snap = await snapFor(c);
      expect(snap.rows.length).toBeGreaterThan(0);
      for (const r of snap.rows) {
        expect([r.kalshi_yes_bid, r.kalshi_yes_ask]).toEqual([0.81, 0.82]);
        expect(r.kalshi_yes).toBeCloseTo(0.815, 10);
        expect(r.quote_age_seconds).toBe(2);
        expect(r.kalshi_quoted_at).toBe('2026-10-23T17:59:58.000Z');
        expect(r.quality_flag).not.toBe('kalshi_stale');
      }
    });
  }

  it('the re-pull fails on a 20-minute-old discovery book → real age, kalshi_stale, nothing playable', async () => {
    globalThis.__refetch = async () => { throw new Error('kalshi 429'); };
    const snap = await snapFor('gold');
    for (const r of snap.rows) {
      expect(r.quote_age_seconds).toBe(20 * 60);
      expect(r.quality_flag).toBe('kalshi_stale');
      expect(r.direction).toBe('PASS');
    }
  });
});
