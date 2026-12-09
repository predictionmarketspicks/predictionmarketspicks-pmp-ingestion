// Bitcoin after hours, switched off (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09 B1).
// (a) — the flag-false daytime path is byte-identical — is test/engine.variance-clock-golden.test.js, which runs
// bitcoin through computeSnapshot with the default afterHours=false against the pre-change fixture.
// (b) an after-hours event prices with no chain and stamps decisions 2–3 · (c) the event filter never gives one
// event to both sessions across a week with a holiday and the 12-24 half day · (d) gold/silver/oil stay dormant
// off-hours · (e) intraday rows carry snapshot_type.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const NOW = new Date('2026-12-12T03:30:00Z'); // Friday 10:30 PM ET — after hours
const SPOT = 100000;

const chainReads = { n: 0 };
const rv20 = { value: 0.5 };

vi.mock('../src/feeds/kalshi.js', () => ({ getQuote: () => null }));
vi.mock('../src/feeds/pyth.js', () => ({ WTI_FRONT_MONTH_SYMBOL: 'WTI', getPrice: () => null }));
vi.mock('../src/feeds/options-provider.js', () => ({
  getChain: () => { chainReads.n += 1; throw new Error('after hours must not read the chain'); },
  fetchPrevClose: async () => { throw new Error('after hours must not read the ETF close'); },
}));
vi.mock('../src/engine/drift.js', () => ({ estimateDrift: async () => ({ mu: 0.05, source: 'test', confidence: 'low' }) }));
vi.mock('../src/engine/vol.js', () => ({
  warmVolCache: async () => {},
  estimateVol: (iv) => ({ sigma_blend: iv, sigma_iv: iv, sigma_rv20: iv, source: 'test_blend' }),
  getRealizedVol20: () => rv20.value,
}));
vi.mock('../src/engine/short-horizon-vol.js', () => ({
  getShortHorizonStats: () => ({ sigma_annual: 0.45, mu_annual: 0, mu_annual_raw: 0, nTicks: 300, lookbackActualMin: 15, source: 'test' }),
}));
vi.mock('../src/engine/metals-15m.js', () => ({ getMetals15mReference: () => null }));
vi.mock('../src/feeds/brti-spot.js', () => ({ getBrtiSpot: () => ({ price: SPOT, source: 'basket', publishTimeMs: null }) }));
vi.mock('../src/feeds/btc-spot.js', () => ({
  getBtcSpot: () => ({ ref: { price: SPOT, source: 'basket', publishTimeMs: null }, pub: { price: SPOT }, refSource: 'basket', pubSource: 'basket', refAgeS: 1 }),
}));
vi.mock('../src/feeds/yahoo-oil.js', () => ({ getOilSpot: () => null, getContractSpot: async () => null }));
vi.mock('../src/feeds/uso-synthetic.js', () => ({ synthesizeWtiSpot: async () => null }));
vi.mock('../src/feeds/fred.js', () => ({ getFredDailyClose: async () => null }));
vi.mock('../src/feeds/kalshi-series.js', () => ({ getActiveSettleContract: async () => null }));
vi.mock('../src/feeds/kalshi-event.js', () => ({
  fetchEvent: async () => null,
  getNextEvent: async () => null,
  refetchEventMarkets: async () => ({ markets: [], fetchedAtMs: null }),
}));
vi.mock('../src/observability/health.js', () => ({
  recordGuardRejection: async () => {}, recordGuardOk: async () => {}, setFeedStatus: () => {}, recordTick: () => {},
}));
vi.mock('../src/delivery/discord.js', () => ({ postBotLog: async () => {} }));

const upserted = [];
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      upsert: (rows) => {
        upserted.push(...rows);
        return { select: async () => ({ data: rows, error: null }) };
      },
    }),
  }),
}));

function btcEvent(closeIso) {
  const markets = [];
  for (let i = -10; i <= 10; i++) {
    const k = SPOT + i * 250;
    const p = 1 / (1 + Math.exp(-1.9 * ((SPOT - k) / 1000)));
    const mid = Math.min(0.97, Math.max(0.03, Math.round(p * 100) / 100));
    markets.push({ ticker: `KXBTCD-26DEC1123-T${k}`, floorStrike: k, yesBid: mid - 0.01, yesAsk: mid + 0.01, lastPrice: mid, volume24h: 400, openInterest: 900 });
  }
  return { eventTicker: 'KXBTCD-26DEC1123', closeTime: closeIso, markets, fetchedAtMs: NOW.getTime() - 5000 };
}

describe('(b) an after-hours event prices with no options input', () => {
  beforeEach(() => { chainReads.n = 0; rv20.value = 0.5; });

  it('never reads the chain and stamps after_hours, null options columns, sigma_blend = rv20', async () => {
    const { computeSnapshot } = await import('../src/engine/commodity-base.js');
    const { COMMODITIES } = await import('../src/engine/commodities.js');
    // 11:00 PM ET close, 30 minutes out.
    const snap = await computeSnapshot(COMMODITIES.bitcoin, btcEvent('2026-12-12T04:00:00Z'), { now: NOW, afterHours: true });
    expect(chainReads.n).toBe(0);
    expect(snap).not.toBeNull();
    expect(snap.meta.afterHours).toBe(true);
    expect(snap.meta.gamma).toBeNull();
    expect(snap.meta.chainContracts).toEqual([]);
    expect(snap.rows.length).toBeGreaterThan(0);
    for (const r of snap.rows) {
      expect(r.snapshot_type).toBe('after_hours');
      expect(r.options_iv).toBeNull();
      expect(r.options_prob).toBeNull();
      expect(r.sigma_iv).toBeNull();
      expect(r.underlying_price).toBeNull();
    }
    const priced = snap.rows.filter((r) => r.prob_physical != null);
    expect(priced.length).toBeGreaterThan(0);
    for (const r of priced) {
      expect(r.model_version).toBe('v2_physical');
      expect(r.sigma_blend).toBe(0.5);
      expect(r.sigma_source).toMatch(/^realized_15m_20d_alpha_\d\.\d\d$/);
      expect(r.prob_physical).toBeGreaterThan(0);
      expect(r.prob_physical).toBeLessThan(1);
    }
    // Probability falls as the strike rises — a sane curve, not a constant.
    const sorted = [...priced].sort((a, b) => a.strike - b.strike);
    expect(sorted[0].prob_physical).toBeGreaterThan(sorted[sorted.length - 1].prob_physical);
  });

  it('skips the snapshot with no_realized_vol when the 20-day number is missing', async () => {
    rv20.value = null;
    const { computeSnapshot, getLastInputSkip } = await import('../src/engine/commodity-base.js');
    const { COMMODITIES } = await import('../src/engine/commodities.js');
    const snap = await computeSnapshot(COMMODITIES.bitcoin, btcEvent('2026-12-12T04:00:00Z'), { now: NOW, afterHours: true });
    expect(snap).toBeNull();
    expect(chainReads.n).toBe(0);
    if (typeof getLastInputSkip === 'function') expect(getLastInputSkip('bitcoin')?.reason).toBe('no_realized_vol');
  });
});

describe('(c) one event, one session', () => {
  const ET_OFFSET_H = 5; // December: EST
  const tick = (y, m, d, h) => `KXBTCD-${String(y).slice(2)}${['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][m - 1]}${String(d).padStart(2, '0')}${String(h).padStart(2, '0')}`;

  it('across 12-21 → 12-27 (a half day and Christmas) no event is accepted by both sessions', async () => {
    const { bitcoinEventFilter, kxbtcdCloseMs } = await import('../src/engine/commodities.js');
    const { isOptionsMarketOpen } = await import('../src/feeds/massive.js');
    const events = [];
    for (let d = 21; d <= 27; d++) for (let h = 0; h < 24; h++) events.push({ event_ticker: tick(2026, 12, d, h) });
    const owner = new Map(); // ticker → 'options' | 'after_hours'
    const closeOf = new Map(events.map((ev) => [ev.event_ticker, kxbtcdCloseMs(ev.event_ticker)]));
    // Walk the week every 15 minutes over the events closing in the next 3 hours (the ones the engine can pick);
    // record which session accepted each.
    const start = Date.UTC(2026, 11, 21, ET_OFFSET_H);
    for (let t = start; t < start + 7 * 86_400_000; t += 15 * 60_000) {
      const session = isOptionsMarketOpen(new Date(t)) ? 'options' : 'after_hours';
      for (const ev of events) {
        const close = closeOf.get(ev.event_ticker);
        if (close <= t || close - t > 3 * 3_600_000) continue;
        if (!bitcoinEventFilter(ev, { afterHoursEnabled: true, nowMs: t })) continue;
        const prev = owner.get(ev.event_ticker);
        if (prev && prev !== session) {
          // An options event may never be accepted after hours, and vice versa.
          throw new Error(`${ev.event_ticker} accepted by both ${prev} and ${session}`);
        }
        owner.set(ev.event_ticker, session);
      }
    }
    expect(owner.get(tick(2026, 12, 24, 14))).toBe('after_hours'); // half day: the 2 PM settle is after hours
    expect(owner.get(tick(2026, 12, 24, 13))).toBe('options');     // ...and 1 PM is the session's last
    expect(owner.get(tick(2026, 12, 23, 16))).toBe('options');     // a full day runs to 4 PM
    expect(owner.get(tick(2026, 12, 25, 12))).toBe('after_hours'); // Christmas: every hour is after hours
    expect(owner.get(tick(2026, 12, 26, 12))).toBe('after_hours'); // Saturday
  });

  it('with the flag off the filter is exactly today\'s (close hour 10–16), whatever the clock', async () => {
    const { bitcoinEventFilter } = await import('../src/engine/commodities.js');
    const nightMs = Date.UTC(2026, 11, 25, 5); // Christmas, midnight ET
    for (let h = 0; h < 24; h++) {
      const ev = { event_ticker: tick(2026, 12, 25, h) };
      expect(bitcoinEventFilter(ev, { afterHoursEnabled: false, nowMs: nightMs })).toBe(h >= 10 && h <= 16);
    }
  });

  it('the bitcoin config is switched on (B4, 2026-12-09) and every other commodity has no after-hours read', async () => {
    const { COMMODITIES } = await import('../src/engine/commodities.js');
    expect(COMMODITIES.bitcoin.afterHours.enabled).toBe(true);
    for (const c of ['gold', 'silver', 'oil']) expect(COMMODITIES[c].afterHours).toBeUndefined();
  });
});

describe('(d) only bitcoin with the flag on wakes off-hours', () => {
  it('gold, silver and oil stay dormant off-hours; bitcoin too while the flag is off', async () => {
    const { COMMODITIES, afterHoursWakeMs } = await import('../src/engine/commodities.js');
    for (const c of ['gold', 'silver', 'oil']) {
      expect(afterHoursWakeMs(COMMODITIES[c], { inBurst: false, marketOpen: false }), c).toBeNull();
    }
    const off = { ...COMMODITIES.bitcoin, afterHours: { ...COMMODITIES.bitcoin.afterHours, enabled: false } };
    expect(afterHoursWakeMs(off, { inBurst: false, marketOpen: false }), 'bitcoin, flag off').toBeNull();
    const on = { ...COMMODITIES.bitcoin, afterHours: { ...COMMODITIES.bitcoin.afterHours, enabled: true } };
    expect(afterHoursWakeMs(on, { inBurst: false, marketOpen: false })).toBe(60_000);
    expect(afterHoursWakeMs(on, { inBurst: false, marketOpen: true })).toBeNull();
    expect(afterHoursWakeMs(on, { inBurst: true, marketOpen: false })).toBeNull();
  });
});

describe('(e) snapshot_type rides both writers', () => {
  beforeEach(() => {
    upserted.length = 0;
    process.env.SUPABASE_URL = 'http://localhost';
    process.env.SUPABASE_SERVICE_KEY = 'test';
    process.env.WRITER_TAG = 'intraday';
  });

  it('intraday rows carry after_hours for the lane and the writer tag otherwise', async () => {
    const { insertCommodityEdgeIntraday } = await import('../src/delivery/supabase.js');
    const base = { snapshot_at: NOW.toISOString(), commodity: 'bitcoin', event_ticker: 'E', event_close_at: NOW.toISOString(), strike: 1 };
    await insertCommodityEdgeIntraday([{ ...base, snapshot_type: 'after_hours' }, { ...base, strike: 2 }]);
    expect(upserted.map((r) => r.snapshot_type)).toEqual(['after_hours', 'intraday']);
  });
});
