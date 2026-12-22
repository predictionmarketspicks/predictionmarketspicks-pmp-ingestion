// The 15-minute recorder as a factory keyed by series — GOLD B2 + SILVER U6, 2026-12-14.
// Bitcoin's capture must be unchanged (feeds.btc15m-capture.test.js still pins it); these
// pin the parts gold and silver add: tickers, listed-only pairs, commodity stamping, the
// watchdog anchor and the engine's live-book read.

import { describe, it, expect } from 'vitest';
import {
  fifteenMinTicker,
  btc15mTicker,
  windowPairs,
  filterListed,
  anyLiveWindow,
  liveTopCents,
  captureStaleTables,
  emptyBook,
  applySnapshot,
  bookRow,
  tradeRow,
  aggregateTrades,
  METALS_CAPTURE_SERIES,
  WATCHDOG_STALE_MS,
  TAPE_STALE_MS,
  createFifteenMinCapture,
} from '../src/feeds/kalshi-btc15m.js';
import { buildPayload, discoveryReusable, METALS } from '../src/engine/metals-15m.js';

const MIN = 60_000;

describe('tickers per series', () => {
  it('gold and silver use the bitcoin ticker shape (live listing 2026-12-14)', () => {
    const close = Date.parse('2026-12-15T03:15:00Z'); // 22:15 ET
    expect(fifteenMinTicker('KXGOLD15M', close)).toEqual({ market: 'KXGOLD15M-26DEC142215-15', event: 'KXGOLD15M-26DEC142215' });
    expect(fifteenMinTicker('KXSILVER15M', close).market).toBe('KXSILVER15M-26DEC142215-15');
    expect(btc15mTicker(close)).toEqual(fifteenMinTicker('KXBTC15M', close));
  });

  it('the metals recorder covers gold and silver with the settles/shadow-tick commodity keys', () => {
    expect(METALS_CAPTURE_SERIES).toEqual([
      { series: 'KXGOLD15M', commodity: 'gold' },
      { series: 'KXSILVER15M', commodity: 'silver' },
    ]);
  });
});

describe('windowPairs + filterListed', () => {
  const now = Date.parse('2026-12-15T03:07:00Z');
  const pairs = windowPairs(METALS_CAPTURE_SERIES, now);

  it('wants the live and next window per series, stamped with series and commodity', () => {
    expect(pairs.map((w) => w.market)).toEqual([
      'KXGOLD15M-26DEC142215-15',
      'KXGOLD15M-26DEC142230-30',
      'KXSILVER15M-26DEC142215-15',
      'KXSILVER15M-26DEC142230-30',
    ]);
    expect(pairs[0]).toMatchObject({ series: 'KXGOLD15M', commodity: 'gold', closeMs: Date.parse('2026-12-15T03:15:00Z') });
    expect(pairs[3].commodity).toBe('silver');
  });

  it('keeps only listed windows — nothing listed means an empty set (socket closes)', () => {
    const listed = new Map([
      ['KXGOLD15M', new Set(['KXGOLD15M-26DEC142215-15'])],
      ['KXSILVER15M', new Set()],
    ]);
    expect(filterListed(pairs, listed).map((w) => w.market)).toEqual(['KXGOLD15M-26DEC142215-15']);
    const none = new Map([['KXGOLD15M', new Set()], ['KXSILVER15M', new Set()]]);
    expect(filterListed(pairs, none)).toEqual([]);
  });

  it('on a failed listing call keeps what is subscribed and, while in session, the next window by its constructed ticker (U1b)', () => {
    const current = new Map([[pairs[2].market, pairs[2]]]);
    const listed = new Map([['KXGOLD15M', new Set([pairs[0].market, pairs[1].market])], ['KXSILVER15M', null]]);
    expect(filterListed(pairs, listed, current, now).map((w) => w.market)).toEqual([
      pairs[0].market,
      pairs[1].market,
      pairs[2].market,
      pairs[3].market, // a 429 no longer costs silver's next window
    ]);
    // after its close it is dropped, and with nothing of silver open the series is out of session: no guess
    const after = filterListed(pairs, listed, current, pairs[2].closeMs).map((w) => w.market);
    expect(after).not.toContain(pairs[2].market);
    expect(after).not.toContain(pairs[3].market);
  });

  it('a failed listing with nothing subscribed for the series guesses nothing (daily break, weekend)', () => {
    const listed = new Map([['KXGOLD15M', null], ['KXSILVER15M', null]]);
    expect(filterListed(pairs, listed, new Map(), now)).toEqual([]);
  });

  it('anyLiveWindow is true only inside a subscribed window', () => {
    expect(anyLiveWindow(pairs, now)).toBe(true);
    expect(anyLiveWindow([pairs[1]], now)).toBe(false); // next window not open yet
    expect(anyLiveWindow([], now)).toBe(false);
  });
});

describe('rows carry the window\'s commodity', () => {
  const w = { market: 'KXGOLD15M-26DEC142215-15', event: 'KXGOLD15M-26DEC142215', closeMs: Date.parse('2026-12-15T03:15:00Z'), commodity: 'gold' };
  const book = emptyBook();
  applySnapshot(book, { yes_dollars_fp: [['0.5400', '120.00']], no_dollars_fp: [['0.4400', '80.00']] });

  it('book rows: commodity gold, pub_spot null (no vendor quote in a table)', () => {
    const r = bookRow(w, book, Date.parse('2026-12-15T03:10:00Z'), null);
    expect(r).toMatchObject({ commodity: 'gold', yes_bid: 0.54, yes_ask: 0.56, bid_size: 120, ask_size: 80, tau_ms: 5 * MIN });
    expect(r.pub_spot).toBeNull();
    expect(r.pub_spot_source).toBeNull();
  });

  it('bitcoin rows still default to btc', () => {
    const { commodity, ...btcW } = w;
    expect(bookRow(btcW, book, Date.parse('2026-12-15T03:10:00Z'), null).commodity).toBe('btc');
  });

  it('trade rows and 10 s buckets keep the taker side and the commodity', () => {
    const msg = { trade_id: 't1', market_ticker: w.market, yes_price_dollars: '0.5500', count_fp: '10.00', taker_side: 'no', ts_ms: Date.parse('2026-12-15T03:10:03Z') };
    const row = tradeRow(msg, () => w.event, 'silver');
    expect(row).toMatchObject({ commodity: 'silver', taker_side: 'no', event_ticker: w.event });
    const { rows } = aggregateTrades([row], Date.parse('2026-12-15T03:11:00Z'));
    expect(rows).toEqual([expect.objectContaining({ commodity: 'silver', taker_side: 'no', prints: 1, contracts: 10, bucket_at: '2026-12-15T03:10:00.000Z' })]);
  });
});

describe('liveTopCents (the engine\'s read)', () => {
  it('whole cents from the socket book; null when disconnected, not ready or empty', () => {
    const b = emptyBook();
    expect(liveTopCents(b, true)).toBeNull();
    applySnapshot(b, { yes_dollars_fp: [['0.6100', '5.00']], no_dollars_fp: [['0.3800', '7.00']] });
    expect(liveTopCents(b, true)).toEqual({ yesBid: 61, yesAsk: 62, bidSize: 5, askSize: 7 });
    expect(liveTopCents(b, false)).toBeNull();
    const empty = emptyBook();
    applySnapshot(empty, { yes_dollars_fp: [], no_dollars_fp: [] });
    expect(liveTopCents(empty, true)).toBeNull();
  });
});

describe('watchdog anchor', () => {
  const t0 = Date.parse('2026-12-14T23:00:00Z');
  it('a market that just reopened is not stale because of the weekend\'s last insert', () => {
    // last insert Friday; market reopened 3 min ago → inside boot grace, nothing stale
    expect(captureStaleTables({ now: t0 + 3 * MIN, startedAt: t0, bookInsertedAt: t0 - 48 * 3600_000, tapeInsertedAt: null })).toEqual([]);
    // 12 min after reopening with no insert → book stale, measured from the reopen
    const s = captureStaleTables({ now: t0 + 12 * MIN, startedAt: t0, bookInsertedAt: t0 - 48 * 3600_000, tapeInsertedAt: null });
    expect(s).toEqual([{ table: 'fifteen_min_book_5s', ageMs: 12 * MIN }]);
    expect(12 * MIN).toBeGreaterThan(WATCHDOG_STALE_MS);
  });

  it('the tape threshold is per recorder (metals 2 h; bitcoin keeps 30 min)', () => {
    const args = { now: t0 + 90 * MIN, startedAt: t0, bookInsertedAt: t0 + 90 * MIN - 5_000, tapeInsertedAt: t0 };
    expect(captureStaleTables(args).map((x) => x.table)).toEqual(['fifteen_min_trades_10s']);
    expect(TAPE_STALE_MS).toBe(30 * MIN);
    expect(captureStaleTables({ ...args, tapeStaleMs: 2 * 3600_000 })).toEqual([]);
  });
});

describe('factory', () => {
  it('builds independent recorders without opening a socket until start()', () => {
    const a = createFifteenMinCapture({ name: 't-a', feedTag: 't_a', seriesList: METALS_CAPTURE_SERIES, killSwitch: 'T_A_OFF', listedOnly: true, label: 'A', healthPath: 'a' });
    const b = createFifteenMinCapture({ name: 't-b', feedTag: 't_b', seriesList: [{ series: 'KXBTC15M', commodity: 'btc' }], killSwitch: 'T_B_OFF', label: 'B', healthPath: 'b' });
    expect(a.getHealth()).toMatchObject({ series: ['KXGOLD15M', 'KXSILVER15M'], wsConnected: false, idle: false, markets: [] });
    expect(b.getHealth().series).toEqual(['KXBTC15M']);
    expect('idle' in b.getHealth()).toBe(false);
    expect(a.getLiveTop('KXGOLD15M-26DEC142215-15')).toBeNull();
  });
});

describe('metals engine reads the socket book (B2)', () => {
  const now = Date.parse('2026-12-15T03:07:00Z');
  const market = {
    ticker: 'KXGOLD15M-26DEC142215-15',
    event_ticker: 'KXGOLD15M-26DEC142215',
    open_time: '2026-12-15T03:00:00Z',
    close_time: '2026-12-15T03:15:00Z',
    floor_strike: 3687.39,
    yes_bid_dollars: '0.4000',
    yes_ask_dollars: '0.4300',
    volume_fp: '100.00',
  };
  const spot = { price: 3688, publishTimeMs: now - 1_000 };
  const stats = { sigma_annual: 0.15, source: 'pyth_short_horizon' };

  it('prices off the socket top when there is one, else REST, and says which', () => {
    const ws = buildPayload(METALS.gold, { markets: [market], spot, stats, now, liveTop: { yesBid: 47, yesAsk: 49 } });
    expect(ws.data.book).toMatchObject({ yes_bid: 47, yes_ask: 49, mid: 48, source: 'ws' });
    const rest = buildPayload(METALS.gold, { markets: [market], spot, stats, now });
    expect(rest.data.book).toMatchObject({ yes_bid: 40, yes_ask: 43, source: 'rest' });
  });

  it('reuses the REST listing only while young, with a locked strike and a live socket book', () => {
    const cache = { at: now - 5_000, markets: [market] };
    expect(discoveryReusable(cache, now, () => true)).toBe(true);
    expect(discoveryReusable(cache, now, () => false)).toBe(false); // no socket book → REST
    expect(discoveryReusable({ ...cache, at: now - 15_000 }, now, () => true)).toBe(false); // too old
    expect(discoveryReusable({ at: now - 5_000, markets: [{ ...market, floor_strike: null }] }, now, () => true)).toBe(false);
    expect(discoveryReusable(cache, Date.parse('2026-12-15T03:15:01Z'), () => true)).toBe(false); // window rolled
    expect(discoveryReusable(null, now, () => true)).toBe(false);
  });
});
