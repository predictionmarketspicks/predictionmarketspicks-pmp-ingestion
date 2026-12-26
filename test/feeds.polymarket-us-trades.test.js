// BTC_MAKER_BUCKETS_2026-12-26 U4 (site repo): Polymarket US bitcoin trade tape, poly_us_updown_trades_10s.
import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';

vi.mock('../src/delivery/supabase.js', () => ({ getClient: () => ({}) }));
vi.mock('../src/feeds/polymarket-us-updown.js', () => ({ currentBtcMarkets: () => [] }));
vi.mock('../src/delivery/discord.js', () => ({ postBotLog: vi.fn(async () => {}) }));

const { parseTradeMessage, takerUpDown, signHeaders, tapeCredentials, createPolyUsTradeTape, toTapeRows } = await import('../src/feeds/polymarket-us-trades.js');

const seed = crypto.randomBytes(32);
const creds = { keyId: 'kid-1', secret: seed.toString('base64') };

function fakeWs() {
  const h = {};
  const s = { sent: [], closed: false, send: (x) => s.sent.push(JSON.parse(x)), addEventListener: (e, f) => { h[e] = f; }, close: () => { s.closed = true; }, fire: (e, d) => h[e]?.(d) };
  return s;
}

describe('parse', () => {
  it('camelCase trade (docs markets page) → one Up print in dollars', () => {
    const p = parseTradeMessage({ trade: { marketSlug: 'cpc-btc-updown-15m-x', price: { value: '0.62', currency: 'USD' }, quantity: { value: '25', currency: 'USD' }, tradeTime: '2026-12-26T21:00:03.120Z', maker: { side: 'ORDER_SIDE_SELL', intent: 'ORDER_INTENT_SELL_LONG' }, taker: { side: 'ORDER_SIDE_BUY', intent: 'ORDER_INTENT_BUY_LONG' } } });
    expect(p).toEqual([{ market_ticker: 'cpc-btc-updown-15m-x', event_ticker: 'cpc-btc-updown-15m-x', commodity: 'btc', ts: '2026-12-26T21:00:03.120Z', yes_price: 0.62, count: 25, taker_side: 'yes' }]);
  });
  it('snake_case and an array; unreadable rows are skipped, never guessed', () => {
    const p = parseTradeMessage({ trades: [
      { market_slug: 'a', price: '0.40', quantity: '3', trade_time: 1798320000000, taker: { intent: 'ORDER_INTENT_BUY_SHORT' } },
      { market_slug: 'a', price: '0.40', quantity: '3', trade_time: 1798320000000, taker: {} },
    ] });
    expect(p).toHaveLength(1);
    expect(p[0].taker_side).toBe('no');
  });
  it('taker intent → Up / Down', () => {
    expect(takerUpDown({ intent: 'ORDER_INTENT_BUY_LONG' })).toBe('yes');
    expect(takerUpDown({ intent: 'ORDER_INTENT_SELL_SHORT' })).toBe('yes');
    expect(takerUpDown({ intent: 'ORDER_INTENT_SELL_LONG' })).toBe('no');
    expect(takerUpDown({ intent: 'ORDER_INTENT_BUY_SHORT' })).toBe('no');
    expect(takerUpDown({ side: 'ORDER_SIDE_BUY' })).toBe(null);
  });
});

describe('auth', () => {
  it('signs ts + GET + path; the signature verifies against the seed\'s public key', () => {
    const h = signHeaders(creds, '/v1/ws/markets', 1798320000000);
    expect(h['X-PM-Access-Key']).toBe('kid-1');
    expect(h['X-PM-Timestamp']).toBe('1798320000000');
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    const pub = crypto.createPublicKey(priv);
    expect(crypto.verify(null, Buffer.from('1798320000000GET/v1/ws/markets'), pub, Buffer.from(h['X-PM-Signature'], 'base64'))).toBe(true);
  });
  it('only its own secrets count — never the bot\'s trading key names', () => {
    expect(tapeCredentials({ POLYUS_KEY_ID: 'x', POLYUS_SECRET_KEY: 'y' })).toBe(null);
    expect(tapeCredentials({ POLYUS_TAPE_KEY_ID: 'x', POLYUS_TAPE_SECRET_KEY: 'y' })).toEqual({ keyId: 'x', secret: 'y' });
  });
});

describe('recorder', () => {
  it('no credentials → idle, no socket', () => {
    let opened = 0;
    const t = createPolyUsTradeTape({ creds: () => null, markets: () => [{ slug: 's', horizon: '15m' }], openSocket: () => { opened += 1; return fakeWs(); } });
    t._test.sync();
    expect(opened).toBe(0);
    expect(t.health().state).toMatch(/no credentials/);
  });
  it('subscribes TRADE on the open bitcoin windows; reopens when the windows change; flushes 10 s rows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-26T21:00:00Z'));
    const socks = [];
    let markets = [{ slug: 'btc5', horizon: '5m' }, { slug: 'btc15', horizon: '15m' }];
    const inserted = [];
    const t = createPolyUsTradeTape({ creds: () => creds, markets: () => markets, openSocket: () => { const s = fakeWs(); socks.push(s); return s; }, insert: async (r) => { inserted.push(...r); } });
    t._test.sync();
    socks[0].fire('open');
    expect(socks[0].sent[0].subscribe).toMatchObject({ subscriptionType: 'SUBSCRIPTION_TYPE_TRADE', marketSlugs: ['btc5', 'btc15'] });
    t._test.sync();
    expect(socks).toHaveLength(1); // same windows: no reopen
    socks[0].fire('message', { data: JSON.stringify({ trade: { marketSlug: 'btc15', price: { value: '0.70' }, quantity: { value: '10' }, tradeTime: '2026-12-26T21:00:01Z', taker: { intent: 'ORDER_INTENT_BUY_LONG' } } }) });
    socks[0].fire('message', { data: JSON.stringify({ trade: { marketSlug: 'btc15', price: { value: '0.72' }, quantity: { value: '30' }, tradeTime: '2026-12-26T21:00:04Z', taker: { intent: 'ORDER_INTENT_BUY_LONG' } } }) });
    vi.setSystemTime(Date.parse('2026-12-26T21:00:20Z'));
    await t._test.flush();
    expect(inserted).toEqual([{ market_slug: 'btc15', coin: 'btc', horizon: '15m', bucket_at: '2026-12-26T21:00:00.000Z', taker_side: 'yes', prints: 2, contracts: 40, vwap: 0.715, min_price: 0.7, max_price: 0.72 }]);
    markets = [{ slug: 'btc5b', horizon: '5m' }, { slug: 'btc15', horizon: '15m' }];
    t._test.sync();
    expect(socks).toHaveLength(2);
    expect(socks[0].closed).toBe(true);
    t.stop();
    vi.useRealTimers();
  });
  it('keeps the first unrecognised message on /health to confirm the live format', () => {
    const socks = [];
    const t = createPolyUsTradeTape({ creds: () => creds, markets: () => [{ slug: 's', horizon: '5m' }], openSocket: () => { const s = fakeWs(); socks.push(s); return s; } });
    t._test.sync();
    socks[0].fire('message', { data: JSON.stringify({ tradeNotification: { foo: 1 } }) });
    expect(t.health().lastUnknown).toContain('tradeNotification');
    t.stop();
  });
  it('toTapeRows maps aggregate rows to the table', () => {
    expect(toTapeRows([{ market_ticker: 'm', bucket_at: 'b', taker_side: 'no', prints: 1, contracts: 2, vwap: 0.3, min_price: 0.3, max_price: 0.3 }], () => '5m'))
      .toEqual([{ market_slug: 'm', coin: 'btc', horizon: '5m', bucket_at: 'b', taker_side: 'no', prints: 1, contracts: 2, vwap: 0.3, min_price: 0.3, max_price: 0.3 }]);
  });
});
