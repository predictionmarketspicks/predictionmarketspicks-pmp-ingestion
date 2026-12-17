// Polymarket US Up/Down capture — pure helpers.
// prediction-marketspicks/handoffs/FINAL_MINUTE_LANE_AND_5MIN_HUB_2026-10-27.md §4.6

import { describe, it, expect } from 'vitest';
import { eventSlug, windowStart, shouldSample, topOfBook, topFromEventMarket, bookTransactMs, bookAgeMs, freshPath, midCents, windowPrices, resolvedResult, ledgerRow, spotColumns, sweepCoins, SWEEP_METALS, COINS, ALTCOINS, sharesTradedFromBbo } from '../src/feeds/polymarket-us-updown.js';

const T = Date.parse('2026-10-27T12:30:00Z');

describe('slug + window', () => {
  it('names the window by its UTC start', () => {
    expect(eventSlug('btc', '5m', T)).toBe('btc-updown-5m-2026-10-27-1230z');
    expect(eventSlug('eth', '15m', Date.parse('2026-11-01T06:15:00Z'))).toBe('eth-updown-15m-2026-11-01-0615z'); // DST day: UTC, no shift
  });
  it('floors to the horizon', () => {
    expect(windowStart(T + 299_999, '5m')).toBe(T);
    expect(windowStart(T + 300_000, '5m')).toBe(T + 300_000);
    expect(windowStart(T + 14 * 60_000, '15m')).toBe(T);
  });
});

describe('cadence', () => {
  it('5m: every 15 s, then every 5 s in the final 90 s → 32 rows a window', () => {
    let n = 0;
    for (let b = T; b < T + 300_000; b += 5_000) if (shouldSample(T + 300_000 - b, '5m', b)) n++;
    expect(n).toBe(32);
  });
  it('15m: only the final 5 minutes', () => {
    expect(shouldSample(600_000, '15m', T)).toBe(false);
    expect(shouldSample(300_000, '15m', T)).toBe(true);
    expect(shouldSample(0, '5m', T)).toBe(false);
  });
  it('BTC 15m: the whole window → 72 rows (every 15 s, 5 s in the final 90 s)', () => {
    let n = 0;
    for (let b = T; b < T + 900_000; b += 5_000) if (shouldSample(T + 900_000 - b, '15m', b, 'btc')) n++;
    expect(n).toBe(72);
    expect(shouldSample(600_000, '15m', T, 'btc')).toBe(true);
    expect(shouldSample(600_000, '15m', T, 'eth')).toBe(false);
  });

  it('samples BTC 5m every 5 s for the whole window, and no other coin', () => {
    expect(shouldSample(200_000, '5m', T + 5_000, 'btc')).toBe(true);
    expect(shouldSample(200_000, '5m', T + 5_000, 'eth')).toBe(false);
    let n = 0;
    for (let b = T; b < T + 300_000; b += 5_000) if (shouldSample(T + 300_000 - b, '5m', b, 'btc')) n++;
    expect(n).toBe(60);
  });
});

describe('spot beside the quote', () => {
  const cb = { price: 113250.5, ageMs: 812.4, source: 'coinbase_ws' };
  it('BTC rows carry the Coinbase print', () => {
    expect(spotColumns('btc', cb)).toEqual({ pub_spot: 113250.5, pub_spot_age_ms: 812, pub_spot_source: 'coinbase_ws' });
  });
  it('never the index-basket fallback, never an unknown coin, null when stale', () => {
    const none = { pub_spot: null, pub_spot_age_ms: null, pub_spot_source: null };
    expect(spotColumns('btc', { ...cb, source: 'brti_basket' })).toEqual(none);
    expect(spotColumns('doge', cb)).toEqual(none);
    expect(spotColumns('btc', null)).toEqual(none);
  });
  it('ETH/SOL/XRP carry their own Coinbase print (2026-10-28)', () => {
    for (const c of ['eth', 'sol', 'xrp']) expect(spotColumns(c, { ...cb, price: 4100.25 }).pub_spot).toBe(4100.25);
  });
});

describe('book', () => {
  const book = { marketData: { bids: [{ px: { value: '0.2700' }, qty: '42' }, { px: { value: '0.2900' }, qty: '60' }], offers: [{ px: { value: '0.3600' }, qty: '10' }, { px: { value: '0.3500' }, qty: '7' }] } };
  it('takes the best level on each side', () => {
    expect(topOfBook(book)).toEqual({ up_bid: 0.29, up_ask: 0.35, bid_size: 60, ask_size: 7 });
  });
  it('event fallback carries no size', () => {
    expect(topFromEventMarket({ bestBidQuote: { value: '0.35' }, bestAskQuote: { value: '0.36' } })).toEqual({ up_bid: 0.35, up_ask: 0.36, bid_size: null, ask_size: null });
  });
  it('mid only on a real two-sided book', () => {
    expect(midCents({ up_bid: 0.29, up_ask: 0.35 })).toBe(32);
    expect(midCents({ up_bid: 0.1, up_ask: 0.4 })).toBeNull();
    expect(midCents({ up_bid: null, up_ask: 0.4 })).toBeNull();
  });
});

describe('ledger', () => {
  const closed = (op, ptb, sp) => ({
    event: {
      slug: 'btc-updown-5m-2026-10-27-1230z',
      closed: true,
      markets: [{
        slug: 'cpc-btc-updown-5m-2026-10-27-1230z',
        closed: true,
        outcomes: '["Yes","No"]',
        outcomePrices: op,
        marketSides: [{ description: 'Yes', long: true }, { description: 'No', long: false }],
        assetPriceTerms: { horizon: '5m', windowStart: '2026-10-27T12:30:00Z', windowEnd: '2026-10-27T12:35:00Z', priceToBeat: { value: ptb }, settlementPrice: { value: sp } },
      }],
    },
  });
  it('reads the result by the long side', () => {
    expect(resolvedResult(closed('["1","0"]').event.markets[0])).toBe('up');
    expect(resolvedResult(closed('["0","1"]').event.markets[0])).toBe('down');
    expect(resolvedResult(closed('["0.5","0.5"]').event.markets[0])).toBeNull();
  });
  it('builds a row with move_bps and the four prices', () => {
    const samples = [
      { tau_ms: 300_000, up_bid: 0.49, up_ask: 0.51 },
      { tau_ms: 60_000, up_bid: 0.7, up_ask: 0.72 },
      { tau_ms: 30_000, up_bid: 0.8, up_ask: 0.82 },
      { tau_ms: 5_000, up_bid: 0.95, up_ask: 0.97 },
    ];
    const r = ledgerRow(closed('["1","0"]', '80063.00', '80116.24'), 'btc', '5m', samples);
    expect(r.result).toBe('up');
    expect(r.move_bps).toBe(6.65);
    expect([r.up_open_c, r.up_t60_c, r.up_t30_c, r.up_final_c]).toEqual([50, 71, 81, 96]);
    expect(r.observations).toBe(4);
    expect(r.source).toBe('worker');
  });
  it('refuses a settlement on the wrong side of the result', () => {
    expect(ledgerRow(closed('["1","0"]', '80063.00', '80000.00'), 'btc', '5m')).toBeNull();
  });
  it('no samples → a backfill-shaped row', () => {
    const r = ledgerRow(closed('["0","1"]', '80063.00', '80000.00'), 'btc', '5m');
    expect(r.source).toBe('backfill');
    expect(r.up_final_c).toBeNull();
  });
  it('15m rows: BTC keeps its opening read; a final-5-minutes-only coin has none', () => {
    const fifteen = (coin) => {
      const b = closed('["1","0"]', '80063.00', '80116.24');
      const m = b.event.markets[0];
      b.event.slug = `${coin}-updown-15m-2026-10-27-1230z`;
      m.slug = `cpc-${coin}-updown-15m-2026-10-27-1230z`;
      m.assetPriceTerms = { ...m.assetPriceTerms, horizon: '15m', windowEnd: '2026-10-27T12:45:00Z' };
      return b;
    };
    const samples = [{ tau_ms: 300_000, up_bid: 0.6, up_ask: 0.62 }, { tau_ms: 5_000, up_bid: 0.95, up_ask: 0.97 }];
    const btc = ledgerRow(fifteen('btc'), 'btc', '15m', [{ tau_ms: 895_000, up_bid: 0.49, up_ask: 0.51 }, ...samples]);
    expect([btc.horizon, btc.up_open_c, btc.up_final_c]).toEqual(['15m', 50, 96]);
    const eth = ledgerRow(fifteen('eth'), 'eth', '15m', samples);
    expect([eth.up_open_c, eth.up_final_c]).toEqual([null, 96]);
    expect(ledgerRow(fifteen('btc'), 'btc', '5m')).toBeNull(); // horizon must match the terms
  });
  it('windowPrices ignores unpriced reads', () => {
    expect(windowPrices([{ tau_ms: 200_000, up_bid: null, up_ask: 0.5 }]).up_open_c).toBeNull();
  });
});

describe('coinbase per-product quotes (bucket-loop §5)', async () => {
  const { parseCoinbaseTicker, getCoinSpot, ALT_PRODUCTS } = await import('../src/feeds/coinbase-ws.js');
  it('keeps the product id so an ETH tick can never overwrite BTC', () => {
    const q = parseCoinbaseTicker({ type: 'ticker', product_id: 'ETH-USD', best_bid: '4100', best_ask: '4100.5', time: '2026-10-28T12:00:00Z' }, Date.parse('2026-10-28T12:00:01Z'));
    expect(q.product).toBe('ETH-USD');
    expect(q.price).toBeCloseTo(4100.25);
  });
  it('subscribes ETH, SOL and XRP; unknown coins and empty sockets give null', () => {
    expect(Object.values(ALT_PRODUCTS)).toEqual(['ETH-USD', 'SOL-USD', 'XRP-USD']);
    expect(getCoinSpot('doge')).toBeNull();
    expect(getCoinSpot('sol')).toBeNull(); // nothing received in a test process
  });
});

describe('book freshness (BTC5M_FAIR_VALUE_LANE U1 fix)', () => {
  it('parses the venue transactTime with nanosecond digits', () => {
    expect(bookTransactMs({ marketData: { transactTime: '2026-12-03T16:58:25.370186787Z' } })).toBe(Date.parse('2026-12-03T16:58:25.370Z'));
    expect(bookTransactMs({ marketData: {} })).toBeNull();
    expect(bookTransactMs(null)).toBeNull();
  });
  it('book age is fetched minus venue time, floored at 0, null when unknown', () => {
    const t = Date.parse('2026-12-03T16:58:25.370Z');
    expect(bookAgeMs(t + 23_460, t)).toBe(23_460);
    expect(bookAgeMs(t - 30, t)).toBe(0);
    expect(bookAgeMs(t, null)).toBeNull();
  });
  it('freshPath adds a unique cache-busting query', () => {
    expect(freshPath('/v1/markets/x/book', 123)).toBe('/v1/markets/x/book?_=123');
    expect(freshPath('/v1/a?b=1', 5)).toBe('/v1/a?b=1&_=5');
  });
});

describe('U4b: Polymarket US 15-minute metals in the sweep', () => {
  it('sweeps gold, silver and WTI at 15m only, beside the four coins', () => {
    expect(SWEEP_METALS).toEqual(['gold', 'silver', 'wti']);
    expect(sweepCoins('15m')).toEqual([...COINS, 'gold', 'silver', 'wti']);
    expect(sweepCoins('5m')).toEqual(COINS);
  });
  it('builds the gateway slug the metals use', () => {
    const s = Date.UTC(2026, 11, 4, 19, 45);
    expect(eventSlug('silver', '15m', s)).toBe('silver-updown-15m-2026-12-04-1945z');
    expect(eventSlug('wti', '15m', s)).toBe('wti-updown-15m-2026-12-04-1945z');
  });
  it('writes a closed metal window as a backfill row with no prices sampled', () => {
    const body = { event: { slug: 'gold-updown-15m-2026-12-04-1945z', closed: true, markets: [{ slug: 'cpausp-x', closed: true, outcomePrices: ['1', '0'], outcomes: ['Up', 'Down'], marketSides: [{ long: true, description: 'Up' }],
      assetPriceTerms: { horizon: '15m', windowStart: '2026-12-04T19:45:00Z', windowEnd: '2026-12-04T20:00:00Z', priceToBeat: { value: '3780.1' }, settlementPrice: { value: '3784.6' } } }] } };
    const row = ledgerRow(body, 'gold', '15m', []);
    expect(row).not.toBeNull();
    expect(row.coin).toBe('gold');
    expect(row.result).toBe('up');
    expect(row.source).toBe('backfill');
    expect(row.up_final_c).toBeNull();
  });
});

describe('altcoins + window volume (PMP POLY_US_ALTCOINS_ONE_PAGE U2)', () => {
  it('captures the four new coins beside the original four, at both horizons', () => {
    expect(ALTCOINS).toEqual(['doge', 'hype', 'zec', 'bnb']);
    expect(COINS).toEqual(['btc', 'eth', 'sol', 'xrp', 'doge', 'hype', 'zec', 'bnb']);
    expect(sweepCoins('5m')).toEqual(COINS);
  });
  it('event slugs follow the existing pattern for a new coin', () => {
    expect(eventSlug('doge', '5m', Date.UTC(2026, 11, 17, 19, 5))).toBe('doge-updown-5m-2026-12-17-1905z');
  });
  it('no spot columns for the new coins', () => {
    expect(spotColumns('doge', { price: 0.1, ageMs: 10, source: 'coinbase' })).toEqual({ pub_spot: null, pub_spot_age_ms: null, pub_spot_source: null });
  });
  it('reads contracts traded from /bbo (live shape 2026-12-17), null when absent, never 0 by default', () => {
    expect(sharesTradedFromBbo({ marketData: { marketSlug: 'cpcdoge-doge-updown-5m-2026-12-17-1905z', sharesTraded: '267.9900', state: 'MARKET_STATE_EXPIRED' } })).toBe(267.99);
    expect(sharesTradedFromBbo({ marketData: { sharesTraded: '0.0000' } })).toBe(0);
    expect(sharesTradedFromBbo({ marketData: {} })).toBeNull();
    expect(sharesTradedFromBbo(null)).toBeNull();
    expect(sharesTradedFromBbo({ marketData: { sharesTraded: 'x' } })).toBeNull();
  });
});
