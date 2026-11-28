// KXBTC15M one-second capture (feeds/kalshi-btc15m.js) + the 1s public spot
// (feeds/coinbase-ws.js). Message shapes are the live frames seen on the Fly
// machine 2026-09-23 (docs.kalshi.com/websockets channel names verified).

import { describe, it, expect } from 'vitest';
import {
  windowCloseMs,
  btc15mTicker,
  emptyBook,
  applySnapshot,
  applyDelta,
  bookTop,
  bookBucketToStore,
  BOOK_EVERY_MS,
  tradeRow,
  bookRow,
  aggregateTrades,
  emptyTouches,
  updateFirstTouch,
  firstTouchRows,
  captureStaleTables,
  WATCHDOG_STALE_MS,
  TAPE_STALE_MS,
} from '../src/feeds/kalshi-btc15m.js';
import { parseCoinbaseTicker, velocityFromBuffer } from '../src/feeds/coinbase-ws.js';

describe('window + ticker', () => {
  it('the live window closes at the next quarter-hour strictly after now', () => {
    const t = Date.parse('2026-09-23T17:18:04Z');
    expect(new Date(windowCloseMs(t)).toISOString()).toBe('2026-09-23T17:30:00.000Z');
    // Exactly on a boundary, that window has closed — the next one is live.
    expect(new Date(windowCloseMs(Date.parse('2026-09-23T17:30:00Z'))).toISOString()).toBe('2026-09-23T17:45:00.000Z');
  });

  it('ticker encodes the ET close (matches Kalshi’s own listing)', () => {
    expect(btc15mTicker(Date.parse('2026-09-23T17:30:00Z'))).toEqual({
      market: 'KXBTC15M-26SEP231330-30',
      event: 'KXBTC15M-26SEP231330',
    });
    // Midnight ET rolls the date and prints hour 00 (listed: opens 03:45Z).
    expect(btc15mTicker(Date.parse('2026-09-24T04:00:00Z')).market).toBe('KXBTC15M-26SEP240000-00');
    expect(btc15mTicker(Date.parse('2026-09-24T03:45:00Z')).market).toBe('KXBTC15M-26SEP232345-45');
  });

  it('standard time shifts the ET offset to −5', () => {
    expect(btc15mTicker(Date.parse('2026-12-01T15:15:00Z')).market).toBe('KXBTC15M-26DEC011015-15');
  });
});

describe('order book', () => {
  const snap = {
    market_ticker: 'M',
    yes_dollars_fp: [['0.9850', '10.00'], ['0.9860', '2605.07']],
    no_dollars_fp: [['0.0120', '50.00'], ['0.0130', '4172.67']],
  };

  it('YES ask is 1 − best NO bid; deci-cent precision survives', () => {
    const b = emptyBook();
    applySnapshot(b, snap);
    expect(bookTop(b)).toEqual({ yesBid: 0.986, bidSize: 2605.07, yesAsk: 0.987, askSize: 4172.67 });
  });

  it('deltas add, subtract and remove levels', () => {
    const b = emptyBook();
    applySnapshot(b, snap);
    applyDelta(b, { side: 'yes', price_dollars: '0.9860', delta_fp: '-2605.07' });
    expect(bookTop(b).yesBid).toBe(0.985);
    applyDelta(b, { side: 'no', price_dollars: '0.0140', delta_fp: '5.00' });
    expect(bookTop(b)).toMatchObject({ yesAsk: 0.986, askSize: 5 });
  });

  it('an empty side is null, never zero', () => {
    const b = emptyBook();
    applySnapshot(b, { market_ticker: 'M', yes_dollars_fp: [['0.40', '1.00']] });
    expect(bookTop(b)).toEqual({ yesBid: 0.4, bidSize: 1, yesAsk: null, askSize: null });
  });
});

describe('rows', () => {
  const w = { market: 'KXBTC15M-26SEP231330-30', event: 'KXBTC15M-26SEP231330', closeMs: Date.parse('2026-09-23T17:30:00Z') };

  it('a book row carries tau, the averaging-window flag and the PUBLIC spot with its age', () => {
    const b = emptyBook();
    applySnapshot(b, { yes_dollars_fp: [['0.5000', '3.00']], no_dollars_fp: [['0.4900', '4.00']] });
    const r = bookRow(w, b, Date.parse('2026-09-23T17:29:30Z'), { price: 84010.025, ageMs: 812.4, source: 'coinbase_ws' });
    expect(r).toMatchObject({ tau_ms: 30_000, in_avg_window: true, yes_bid: 0.5, yes_ask: 0.51, pub_spot: 84010.025, pub_spot_age_ms: 812, pub_spot_source: 'coinbase_ws' });
    expect(Object.keys(r).some((k) => /ref|brti|cf_|avg_60/.test(k))).toBe(false);
    expect(bookRow(w, b, Date.parse('2026-09-23T17:20:00Z'), null).in_avg_window).toBe(false);
  });

  it('no row before the snapshot, or when the book is empty', () => {
    expect(bookRow(w, emptyBook(), Date.now(), null)).toBeNull();
    const b = emptyBook();
    applySnapshot(b, {});
    expect(bookRow(w, b, Date.now(), null)).toBeNull();
  });

  it('trade rows keep fractional contracts and refuse junk', () => {
    const msg = {
      trade_id: '0723f264-a371-9b3a-74d3-af1bf10c1d48', market_ticker: w.market,
      yes_price_dollars: '0.9880', count_fp: '0.01', taker_side: 'yes', ts_ms: 1790184251047,
    };
    expect(tradeRow(msg, () => w.event)).toMatchObject({ yes_price: 0.988, count: 0.01, taker_side: 'yes', event_ticker: w.event });
    expect(tradeRow({ ...msg, taker_side: 'up' }, () => w.event)).toBeNull();
    expect(tradeRow({ ...msg, trade_id: undefined }, () => w.event)).toBeNull();
  });
});

describe('trade aggregation (10s buckets per side)', () => {
  const p = (ts, price, side, count, market = 'M') => ({ commodity: 'btc', market_ticker: market, event_ticker: 'E', ts, yes_price: price, taker_side: side, count });
  const now = Date.parse('2026-09-23T17:30:25.500Z');

  it('one row per (market, bucket, side): prints, contracts, VWAP, min/max', () => {
    const { rows, pending } = aggregateTrades([
      p('2026-09-23T17:30:01.100Z', 0.5, 'yes', 1),
      p('2026-09-23T17:30:09.900Z', 0.6, 'yes', 3),
      p('2026-09-23T17:30:05.000Z', 0.55, 'no', 2),
      p('2026-09-23T17:30:10.000Z', 0.4, 'yes', 1),
    ], now);
    expect(pending).toEqual([]);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.bucket_at === '2026-09-23T17:30:00.000Z' && r.taker_side === 'yes')).toEqual({
      commodity: 'btc', market_ticker: 'M', event_ticker: 'E', bucket_at: '2026-09-23T17:30:00.000Z', taker_side: 'yes',
      prints: 2, contracts: 4, vwap: 0.575, min_price: 0.5, max_price: 0.6,
    });
  });

  it('holds back a bucket until 3s after it ends — a bucket is flushed once', () => {
    const { rows, pending } = aggregateTrades([p('2026-09-23T17:30:21.000Z', 0.5, 'yes', 1), p('2026-09-23T17:30:09.000Z', 0.5, 'yes', 1)], now);
    expect(rows.map((r) => r.bucket_at)).toEqual(['2026-09-23T17:30:00.000Z']);
    expect(pending).toHaveLength(1);
  });
});

describe('first touch (in memory, 1s)', () => {
  it('records the FIRST second each side’s ask reaches ≤ L, per level', () => {
    const ft = emptyTouches();
    updateFirstTouch(ft, { yesBid: 0.70, yesAsk: 0.72 }, 1000, 800_000); // NO ask 30¢
    updateFirstTouch(ft, { yesBid: 0.86, yesAsk: 0.87 }, 2000, 799_000); // NO ask 14¢
    updateFirstTouch(ft, { yesBid: 0.60, yesAsk: 0.62 }, 3000, 798_000); // back up — no rewrite
    const rows = firstTouchRows('E', ft);
    const no = Object.fromEntries(rows.filter((r) => r.side === 'no').map((r) => [r.level_c, r.tau_ms]));
    expect(no).toEqual({ 15: 799_000, 20: 799_000, 25: 799_000, 33: 800_000, 40: 800_000, 45: 800_000 });
    expect(rows.filter((r) => r.side === 'yes')).toEqual([]);
  });

  it('an ask exactly at L counts (floating error does not)', () => {
    const ft = updateFirstTouch(emptyTouches(), { yesBid: null, yesAsk: 0.33 }, 0, 1);
    expect(ft.yes.has(33)).toBe(true);
    expect(ft.no.size).toBe(0);
  });
});

describe('coinbase 1s spot', () => {
  it('mid of the quote, never the last trade; future timestamps clamp to now', () => {
    const now = Date.parse('2026-09-23T17:19:02Z');
    const q = parseCoinbaseTicker({ type: 'ticker', price: '84010.02', best_bid: '84010.02', best_ask: '84010.03', time: '2026-09-23T17:19:01.643760Z' }, now);
    expect(q.price).toBeCloseTo(84010.025, 6);
    expect(q.publishTimeMs).toBe(Date.parse('2026-09-23T17:19:01.643Z'));
    expect(parseCoinbaseTicker({ type: 'ticker', best_bid: '1', best_ask: '2', time: '2026-09-23T17:20:00Z' }, now).publishTimeMs).toBe(now);
  });

  it('crossed, one-sided or non-ticker frames are not a price', () => {
    expect(parseCoinbaseTicker({ type: 'ticker', best_bid: '2', best_ask: '1' })).toBeNull();
    expect(parseCoinbaseTicker({ type: 'ticker', best_bid: '0', best_ask: '1' })).toBeNull();
    expect(parseCoinbaseTicker({ type: 'subscriptions' })).toBeNull();
  });
});

describe('velocity (public 1s spot)', () => {
  const T = Date.parse('2026-09-23T17:40:00Z');
  const buf = (fn) => Array.from({ length: 181 }, (_, i) => ({ t: T - (180 - i) * 1000, price: fn(i), source: 'coinbase_ws' }));

  it('a steady climb reads UP; pace compares the last minute to the 3-minute pace', () => {
    const v = velocityFromBuffer(buf((i) => 84000 * (1 + 0.0005 * (i / 180))), T);
    expect(v).toMatchObject({ direction: 'up', pace: 'steady', source: 'coinbase_ws' });
    expect(v.ret_3m_pct).toBeCloseTo(0.05, 3);
  });

  it('a move concentrated in the last minute is ACCELERATING', () => {
    const v = velocityFromBuffer(buf((i) => (i < 120 ? 84000 : 84000 * (1 + 0.0006 * ((i - 120) / 60)))), T);
    expect(v).toMatchObject({ direction: 'up', pace: 'accelerating' });
  });

  it('a 3-min move under Q1 (0.0154%) is FLAT; a reversal in the last minute is FADING', () => {
    expect(velocityFromBuffer(buf(() => 84000), T).direction).toBe('flat');
    const v = velocityFromBuffer(buf((i) => (i < 120 ? 84000 * (1 - 0.001 * (i / 120)) : 83916 + (i - 120) * 0.3)), T);
    expect(v).toMatchObject({ direction: 'down', pace: 'fading' });
  });

  it('null while warming or stale — never a guessed read', () => {
    expect(velocityFromBuffer(buf(() => 84000).slice(100), T)).toBeNull();
    expect(velocityFromBuffer(buf(() => 84000), T + 10_000)).toBeNull();
  });
});

describe('bookBucketToStore — store on bucket crossing (P4, 2026-10-10)', () => {
  it('a clock that skips seconds 5, 10 and 15 still writes one row per 5s bucket', () => {
    const base = Date.UTC(2026, 9, 12, 14, 0, 0); // weekday, 10:00 ET
    let last = 0; // bucket of second 0 already stored
    last = Math.floor(base / BOOK_EVERY_MS);
    const stored = [];
    for (const s of [1, 2, 3, 4, 6, 7, 8, 9, 11, 12, 13, 14, 16]) { // 5, 10, 15 never ticked
      const b = bookBucketToStore(last, base + s * 1000);
      if (b != null) { stored.push(b * BOOK_EVERY_MS - base); last = b; }
    }
    expect(stored).toEqual([5000, 10000, 15000]); // the old `% 5000 === 0` test wrote none of these
  });
  it('never stores the same bucket twice, and stores the first bucket it sees', () => {
    const t = Date.UTC(2026, 9, 12, 14, 0, 2);
    const b = bookBucketToStore(undefined, t);
    expect(b).toBe(Math.floor(t / BOOK_EVERY_MS));
    expect(bookBucketToStore(b, t + 1000)).toBeNull();
  });
});

describe('capture staleness watchdog (EDGE_LOOP_V3 U9)', () => {
  const startedAt = Date.parse('2026-11-28T00:00:00Z');
  const at = (min) => startedAt + min * 60_000;
  it('boot grace: nothing is stale in the first 5 minutes', () => {
    expect(captureStaleTables({ now: at(4), startedAt, bookInsertedAt: null, tapeInsertedAt: null })).toEqual([]);
  });
  it('healthy book + tape → no finding', () => {
    expect(captureStaleTables({ now: at(120), startedAt, bookInsertedAt: at(119.9), tapeInsertedAt: at(119.5) })).toEqual([]);
  });
  it('book stalled → only the book is reported (a dead socket also starves the tape)', () => {
    const out = captureStaleTables({ now: at(120), startedAt, bookInsertedAt: at(120) - WATCHDOG_STALE_MS - 1, tapeInsertedAt: at(60) });
    expect(out.map((s) => s.table)).toEqual(['fifteen_min_book_5s']);
  });
  it('book fresh, tape silent past 30 min → the tape table is reported', () => {
    const out = captureStaleTables({ now: at(120), startedAt, bookInsertedAt: at(119.9), tapeInsertedAt: at(120) - TAPE_STALE_MS - 1 });
    expect(out.map((s) => s.table)).toEqual(['fifteen_min_trades_10s']);
  });
  it('a quiet tape inside 30 min is not a finding', () => {
    expect(captureStaleTables({ now: at(120), startedAt, bookInsertedAt: at(119.9), tapeInsertedAt: at(100) })).toEqual([]);
  });
  it('never names the retired first-hour tables', () => {
    const out = captureStaleTables({ now: at(600), startedAt, bookInsertedAt: null, tapeInsertedAt: null });
    expect(out.map((s) => s.table).join()).not.toMatch(/fifteen_min_trades(_1s)?(,|$)/);
  });
});
