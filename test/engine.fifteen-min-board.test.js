// fifteen-min-board — the `fifteen-min-open` row the site's 15-minute board reads first
// (handoffs/FIFTEEN_MIN_BOARD_ENGINE_FEED_2026-10-07.md §4 A3). Every guard is shown
// firing on a planted bad input next to its clean control.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  FIFTEEN_MIN_BOARD_SERIES,
  SLIM_FIELDS,
  RELIST_INTERVAL_MS,
  EMPTY_INTERVAL_MS,
  MAX_LISTINGS_PER_PASS,
  SLUG,
  slimMarket,
  isListingDue,
  openTickers,
  applyRead,
  applyPrices,
  buildEnvelope,
  msUntilTurnover,
  orderDue,
  runFifteenMinBoardOnce,
  __test__,
} from '../src/engine/fifteen-min-board.js';

const now = Date.parse('2026-10-07T16:05:00Z');
const live = {
  ticker: 'KXETH15M-26OCT071215-15',
  event_ticker: 'KXETH15M-26OCT071215',
  status: 'active',
  open_time: '2026-10-07T16:00:00Z',
  close_time: '2026-10-07T16:15:00Z',
  floor_strike: 2569.08,
  yes_bid_dollars: '0.7500',
  yes_ask_dollars: '0.7700',
  volume_fp: '1234.00',
  // fields that must never reach the anon-readable row:
  expiration_value: '2571.11',
  settlement_value: 1,
  result: 'yes',
  rules_primary: 'long text',
};

beforeEach(() => __test__.reset());
afterEach(() => vi.useRealTimers());

describe('whitelist', () => {
  it('a raw market carrying settle fields is written with exactly the whitelist keys', () => {
    const slim = slimMarket(live);
    expect(Object.keys(slim).sort()).toEqual(SLIM_FIELDS.filter((k) => k in live).sort());
    for (const k of Object.keys(slim)) expect(SLIM_FIELDS).toContain(k);
    expect(slim).not.toHaveProperty('expiration_value');
    expect(slim).not.toHaveProperty('settlement_value');
    expect(slim).not.toHaveProperty('result');
    expect(JSON.stringify(slim)).not.toMatch(/_value"/);
  });

  it('the whitelist itself names no *_value field', () => {
    expect(SLIM_FIELDS.some((k) => /_value$/.test(k))).toBe(false);
  });
});

describe('applyRead', () => {
  it('control: a good read replaces the markets and stamps fetched_at', () => {
    const e = applyRead(undefined, { ok: true, markets: [live] }, now);
    expect(e.fetched_at).toBe(new Date(now).toISOString());
    expect(e.markets).toHaveLength(1);
    expect(e.error).toBeUndefined();
  });

  it('a failed read keeps the previous markets + fetched_at and sets error', () => {
    const prev = applyRead(undefined, { ok: true, markets: [live] }, now - 30_000);
    const e = applyRead(prev, { ok: false, status: 502, error: 'kalshi KXETH15M HTTP 502' }, now);
    expect(e.markets).toEqual(prev.markets);
    expect(e.fetched_at).toBe(prev.fetched_at);
    expect(e.error).toMatch(/502/);
  });

  it('[] from Kalshi is stored as markets: [] (nothing listed), not an error', () => {
    const e = applyRead(undefined, { ok: true, markets: [] }, now);
    expect(e.markets).toEqual([]);
    expect(e.error).toBeUndefined();
    expect(e.fetched_at).toBe(new Date(now).toISOString());
  });

  it('a 404 (series not listed) is stored as [] too, never as an error', () => {
    const e = applyRead(undefined, { ok: false, status: 404, error: 'HTTP 404' }, now);
    expect(e.markets).toEqual([]);
    expect(e.error).toBeUndefined();
  });
});

describe('envelope', () => {
  it('stale is true when any series has an error; the errored series keeps its last markets', () => {
    const good = applyRead(undefined, { ok: true, markets: [live] }, now - 20_000);
    const series = {
      KXETH15M: applyRead(good, { ok: false, status: 500, error: 'HTTP 500' }, now),
      KXBTC15M: applyRead(undefined, { ok: true, markets: [] }, now),
    };
    const env = buildEnvelope(series, now);
    expect(env.stale).toBe(true);
    expect(env.data.v).toBe(1);
    expect(env.data.series.KXETH15M.markets).toHaveLength(1);
    expect(env.data.series.KXETH15M.error).toMatch(/500/);
    expect(env._raw).toEqual([]);
  });

  it('control: no errors → stale false', () => {
    const env = buildEnvelope({ KXBTC15M: applyRead(undefined, { ok: true, markets: [live] }, now) }, now);
    expect(env.stale).toBe(false);
    expect(env.as_of).toBe(new Date(now).toISOString());
  });

  it('a series never read successfully is left out (the site reads it live)', () => {
    const env = buildEnvelope({ KXBTC15M: applyRead(undefined, { ok: false, status: 500, error: 'x' }, now) }, now);
    expect(env.data.series).not.toHaveProperty('KXBTC15M');
    expect(env.stale).toBe(true);
  });
});

describe('cadence', () => {
  const next = { ...live, ticker: 'NEXT', open_time: '2026-10-07T16:15:00Z', close_time: '2026-10-07T16:30:00Z' };

  it('a listing is due only when the next window is unknown, and not before the wait is over', () => {
    expect(isListingDue(undefined, now)).toBe(true);
    // next window known: never due, however old the last listing
    expect(isListingDue({ markets: [live, next], lastAttemptAt: now - 14 * 60_000 }, now)).toBe(false);
    // …until that window opens and the one after it is unknown
    expect(isListingDue({ markets: [live, next], lastAttemptAt: now }, now + 11 * 60_000)).toBe(true);
    const noNext = { markets: [live], lastAttemptAt: now };
    expect(isListingDue(noNext, now + 30_000)).toBe(false);
    expect(isListingDue(noNext, now + RELIST_INTERVAL_MS)).toBe(true);
    const empty = { markets: [], lastAttemptAt: now };
    expect(isListingDue(empty, now + RELIST_INTERVAL_MS)).toBe(false);
    expect(isListingDue(empty, now + EMPTY_INTERVAL_MS)).toBe(true);
    // a window Kalshi stopped returning makes the series due although a next one is stored
    expect(isListingDue({ markets: [live, next], lastAttemptAt: now - 61_000, missing: true }, now)).toBe(true);
  });

  it('turnover pass lands 2 s after each quarter hour', () => {
    expect(msUntilTurnover(Date.parse('2026-10-07T16:14:50Z'))).toBe(12_000);
    expect(msUntilTurnover(Date.parse('2026-10-07T16:15:01Z'))).toBe(1_000);
    expect(msUntilTurnover(Date.parse('2026-10-07T16:15:02Z'))).toBe(15 * 60_000);
  });
});

describe('series list', () => {
  // Hard-coded from the site's lib/fifteen-min/series.ts `status: 'dormant'` rows.
  const DORMANT = ['KXADA15M', 'KXBCH15M', 'KXTON15M', 'KXCRYPTOCOMP15M'];

  it('contains no dormant ticker', () => {
    for (const t of DORMANT) expect(FIFTEEN_MIN_BOARD_SERIES).not.toContain(t);
  });

  it('is the 30 non-dormant series, no duplicates', () => {
    expect(FIFTEEN_MIN_BOARD_SERIES).toHaveLength(30);
    expect(new Set(FIFTEEN_MIN_BOARD_SERIES).size).toBe(30);
  });
});

describe('one pass', () => {
  const noSleep = async () => {};
  const noWrite = async () => {};
  const Q = 15 * 60_000;
  const START = Date.parse('2026-12-28T14:01:00Z');
  const iso = (ms) => new Date(ms).toISOString();
  const http = (status, retryAfter) => Object.assign(new Error(`kalshi HTTP ${status}`), { status, retryAfter });
  const win = (series, openMs, bid = '0.5000') => ({
    ticker: `${series}-${openMs}`, event_ticker: `${series}-E${openMs}`, status: 'active',
    open_time: iso(openMs), close_time: iso(openMs + Q), yes_bid_dollars: bid, yes_ask_dollars: '0.9000', expiration_value: '1',
  });
  // A Kalshi that lists live + next for every series, and prices any ticker asked for.
  const kalshi = () => {
    const k = { listings: [], priceCalls: [], bid: '0.6000' };
    k.fetcher = async (s, { now: t }) => {
      k.listings.push(s);
      const o = Math.floor(t / Q) * Q;
      return [win(s, o), win(s, o + Q)];
    };
    k.priceFetcher = async (tickers) => {
      k.priceCalls.push(tickers);
      return tickers.map((x) => { const at = x.lastIndexOf('-'); return win(x.slice(0, at), Number(x.slice(at + 1)), k.bid); });
    };
    return k;
  };
  // Listings are stamped with Date.now(), so the clock itself must move between passes.
  const clock = () => vi.useFakeTimers({ toFake: ['Date'] });
  const pass = (t, k, over = {}) => {
    vi.setSystemTime(t);
    return runFifteenMinBoardOnce({ now: t, fetcher: k.fetcher, priceFetcher: k.priceFetcher, writer: noWrite, sleep: noSleep, ...over });
  };
  const warm = async (k) => { for (let i = 0; i < 4; i++) await pass(START + i * 15_000, k); return START + 4 * 15_000; };

  it('writes ONE row to fifteen-min-open/hero, whitelist fields only, and reaches all 30 series in four passes', async () => {
    clock();
    const k = kalshi();
    const writes = [];
    for (let i = 0; i < 4; i++) await pass(START + i * 15_000, k, { writer: async (slug, env, variants) => writes.push({ slug, env, variants }) });
    expect(writes).toHaveLength(4);
    expect(writes[3].slug).toBe(SLUG);
    expect(writes[3].variants).toEqual(['hero']);
    expect(Object.keys(writes[3].env.data.series)).toHaveLength(30);
    expect(new Set(k.listings).size).toBe(30);
    expect(k.listings).toHaveLength(30);
    expect(JSON.stringify(writes)).not.toMatch(/expiration_value|settlement_value|"result"|lastAttemptAt/);
    // the row's shape is what the site reads: nothing added to an entry
    expect(Object.keys(writes[3].env.data.series.KXBTC15M)).toEqual(['fetched_at', 'markets']);
  });

  it('once every window is known, a pass is ONE Kalshi call and every price in the row is new', async () => {
    clock();
    const k = kalshi();
    const t = await warm(k);
    k.listings.length = 0; k.priceCalls.length = 0; k.bid = '0.7300';
    const r = await pass(t, k);
    expect(r).toMatchObject({ written: true, attempted: 1, succeeded: 1 });
    expect(k.listings).toEqual([]);
    expect(k.priceCalls).toHaveLength(1);
    expect(k.priceCalls[0]).toHaveLength(60); // live + next for 30 series
    for (const e of Object.values(__test__.state.series)) {
      expect(e.fetched_at).toBe(iso(t));
      expect(e.markets.map((m) => m.yes_bid_dollars)).toEqual(['0.7300', '0.7300']);
    }
  });

  it('turnover: the stored next window is priced on the first pass; listings spread, 8 a pass at most', async () => {
    clock();
    const k = kalshi();
    await warm(k);
    const open = Math.floor(START / Q) * Q + Q;
    const perPass = [];
    for (let i = 0; i < 5; i++) {
      k.listings.length = 0;
      await pass(open + 2_000 + i * 15_000, k);
      perPass.push(k.listings.length);
      for (const s of FIFTEEN_MIN_BOARD_SERIES) {
        const e = __test__.state.series[s];
        const m = e.markets.find((x) => x.ticker === `${s}-${open}`);
        expect(m, `${s} pass ${i}`).toBeTruthy();
        expect(e.fetched_at).toBe(iso(open + 2_000 + i * 15_000));
      }
    }
    expect(perPass).toEqual([8, 8, 8, 6, 0]);
    expect(MAX_LISTINGS_PER_PASS).toBe(8);
  });

  it('a failed price call keeps every old price and its time, and says so', async () => {
    clock();
    const k = kalshi();
    const t = await warm(k);
    const before = structuredClone(__test__.state.series.KXGOLD15M);
    let env;
    await pass(t, k, { priceFetcher: async () => { throw http(502); }, writer: async (_s, e) => { env = e; } });
    expect(env.stale).toBe(true);
    expect(env.data.series.KXGOLD15M).toEqual({ fetched_at: before.fetched_at, markets: before.markets, error: 'kalshi HTTP 502' });
    // control: the next good call clears it
    await pass(t + 15_000, k, { writer: async (_s, e) => { env = e; } });
    expect(env.stale).toBe(false);
  });

  it('a 429 on the price call pauses the listings and the next pass, for its Retry-After', async () => {
    clock();
    const k = kalshi();
    await pass(START, k); // 8 of 30 listed
    k.listings.length = 0;
    await pass(START + 15_000, k, { priceFetcher: async () => { throw http(429, '30'); } });
    expect(k.listings).toEqual([]);
    k.priceCalls.length = 0;
    await pass(START + 30_000, k);
    expect(k.priceCalls).toEqual([]);
    await pass(START + 46_000, k);
    expect(k.priceCalls).toHaveLength(1);
  });

  it('a 429 on a listing stops the pass and leaves the prices it already has clean', async () => {
    clock();
    const k = kalshi();
    await warm(k);
    const open = Math.floor(START / Q) * Q + Q;
    let calls = 0;
    await pass(open + 2_000, k, { fetcher: async () => { calls += 1; throw http(429, '30'); } });
    // Up to 4 workers were already past the pause check; nothing after them runs.
    expect(calls).toBeLessThanOrEqual(4);
    expect(Object.values(__test__.state.series).some((e) => e.error)).toBe(false);
    expect(__test__.state.lastListingError).toMatch(/429/);
  });

  it('a ticker Kalshi stops returning: the series keeps its old price with an error, then is listed again', async () => {
    clock();
    const k = kalshi();
    const t = await warm(k);
    const gone = (tickers) => k.priceFetcher(tickers.filter((x) => !x.startsWith('KXGOLD15M')));
    await pass(t - 5_000, k, { priceFetcher: gone }); // before gold's own 60 s relist wait is over
    expect(__test__.state.series.KXGOLD15M.error).toMatch(/missing from the price read/);
    expect(__test__.state.series.KXSILVER15M.error).toBeUndefined();
    k.listings.length = 0;
    await pass(t + 60_000, k, { priceFetcher: gone });
    expect(k.listings).toEqual(['KXGOLD15M']);
    expect(__test__.state.series.KXGOLD15M.error).toBeUndefined();
    expect(buildEnvelope(__test__.state.series, t).data.series.KXGOLD15M).not.toHaveProperty('missing');
  });

  it('openTickers leaves out closed windows; applyPrices drops them from the entry', () => {
    const o = Math.floor(START / Q) * Q;
    const st = { KXBTC15M: { fetched_at: iso(START), lastAttemptAt: START, markets: [win('KXBTC15M', o - Q), win('KXBTC15M', o)] } };
    expect(openTickers(st, START)).toEqual([`KXBTC15M-${o}`]);
    applyPrices(st, { ok: true, markets: [win('KXBTC15M', o, '0.8000')] }, START);
    expect(st.KXBTC15M.markets).toHaveLength(1);
    expect(st.KXBTC15M.markets[0].yes_bid_dollars).toBe('0.8000');
  });

  it('orderDue: never-attempted first, then oldest attempt; ties keep list order', () => {
    const st = { A: { lastAttemptAt: 300 }, B: { lastAttemptAt: 100 }, D: { lastAttemptAt: 100 } };
    expect(orderDue(['A', 'B', 'C', 'D', 'E'], st)).toEqual(['C', 'E', 'B', 'D', 'A']);
  });

  it('a listing budget shorter than a pass still reaches every series (no starved tail)', async () => {
    // Kalshi allows 5 listings, then answers 429 for the rest of the pass (the 2026-12-28 shape).
    clock();
    const k = kalshi();
    for (let i = 0; i < 12; i++) {
      __test__.state.pausedUntil = 0;
      let used = 0;
      await pass(START + i * 15_000, k, { fetcher: async (s, o) => { used += 1; if (used > 5) throw http(429, '1'); return k.fetcher(s, o); } });
    }
    expect(FIFTEEN_MIN_BOARD_SERIES.filter((s) => __test__.state.series[s]?.fetched_at == null)).toEqual([]);
  });

  it('a pass where nothing is listed and nothing is due still writes (as_of advances)', async () => {
    const t0 = Date.now();
    for (const t of FIFTEEN_MIN_BOARD_SERIES) __test__.state.series[t] = { fetched_at: iso(t0), markets: [], lastAttemptAt: t0 };
    let calls = 0;
    const count = async () => { calls += 1; return []; };
    const r = await runFifteenMinBoardOnce({ now: t0, fetcher: count, priceFetcher: count, writer: noWrite, sleep: noSleep });
    expect(calls).toBe(0);
    expect(r.written).toBe(true);
  });
});
