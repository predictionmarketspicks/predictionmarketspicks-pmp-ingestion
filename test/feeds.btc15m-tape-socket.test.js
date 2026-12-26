// BTC_MAKER_BUCKETS_2026-12-26 U2 (site repo): the `trade` channel rides its own socket. A book seq gap tears the
// book socket down (~65 an hour live, more on busy weekdays) and the prints in each reconnect were lost: tape
// coverage 37–75% of Kalshi volume on weekdays, 97–100% on weekends (Dec 12–26). The tape socket follows the window
// set and never reconnects for a book gap.
import { describe, it, expect, vi, afterEach } from 'vitest';
import WebSocket from 'ws';
import { createFifteenMinCapture, fifteenMinTicker } from '../src/feeds/kalshi-btc15m.js';

vi.mock('../src/delivery/supabase.js', () => ({
  insertFifteenMinBookRows: vi.fn(async () => {}),
  insertFifteenMinTrades: vi.fn(async () => {}),
  insertFifteenMinFirstTouch: vi.fn(async () => {}),
  insertBtc15mLockObs: vi.fn(async () => {}),
}));
vi.mock('../src/delivery/discord.js', () => ({ postBotLog: vi.fn(async () => {}) }));

function fakeSocket() {
  const handlers = {};
  const sock = {
    readyState: WebSocket.OPEN,
    sent: [],
    closed: false,
    send: (s) => sock.sent.push(JSON.parse(s)),
    on: (ev, fn) => { handlers[ev] = fn; },
    removeAllListeners: () => {},
    close: () => { sock.closed = true; },
    fire: (ev, ...a) => handlers[ev]?.(...a),
  };
  return sock;
}

const BTC = [{ series: 'KXBTC15M', commodity: 'btc' }];
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

function recorder() {
  const books = [];
  const tapes = [];
  const rec = createFifteenMinCapture({
    name: 'tape', feedTag: 't_tape', seriesList: BTC, killSwitch: 'T_TAPE_OFF', label: 'T', healthPath: 't',
    separateTape: true,
    openSocket: () => { const s = fakeSocket(); books.push(s); return s; },
    openTapeSocket: () => { const s = fakeSocket(); tapes.push(s); return s; },
  });
  return { rec, books, tapes };
}

describe('separate tape socket', () => {
  it('book socket subscribes orderbook_delta only; the tape socket subscribes trade, one subscribe per market', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:10:00Z'));
    const { rec, books, tapes } = recorder();
    await rec._test.connect();
    books[0].fire('open');
    tapes[0].fire('open');
    const bookSubs = books[0].sent.filter((c) => c.cmd === 'subscribe');
    const tapeSubs = tapes[0].sent.filter((c) => c.cmd === 'subscribe');
    expect(bookSubs.map((c) => c.params.channels)).toEqual([['orderbook_delta'], ['orderbook_delta']]);
    expect(tapeSubs.map((c) => c.params.channels)).toEqual([['trade'], ['trade']]);
    expect(tapeSubs.map((c) => c.params.market_tickers)).toEqual(bookSubs.map((c) => c.params.market_tickers));
    expect(rec.getHealth().tape.connected).toBe(true);
    rec.stop();
  });

  it('a book seq gap reconnects the book socket only; prints keep landing from the tape socket', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:10:00Z'));
    const { rec, books, tapes } = recorder();
    await rec._test.connect();
    books[0].fire('open');
    tapes[0].fire('open');
    const live = fifteenMinTicker('KXBTC15M', Date.parse('2026-12-22T14:15:00Z')).market;
    rec._test.onMessage({ type: 'orderbook_snapshot', sid: 3, seq: 1, msg: { market_ticker: live, yes_dollars_fp: [], no_dollars_fp: [] } });
    rec._test.onMessage({ type: 'orderbook_delta', sid: 3, seq: 5, msg: { market_ticker: live } }); // gap 1 → 5
    expect(rec.getHealth().seqGapReconnects).toBe(1);
    expect(books[0].closed).toBe(true);
    expect(tapes[0].closed).toBe(false);
    // the reconnect lands on the same windows: the tape socket is not reopened
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(books.length).toBe(2);
    expect(tapes.length).toBe(1);
    expect(rec.getHealth().tape.opens).toBe(1);
    // a print during the book reconnect is kept
    tapes[0].fire('message', Buffer.from(JSON.stringify({ type: 'trade', sid: 9, msg: { trade_id: 't-1', market_ticker: live, yes_price_dollars: '0.6100', count_fp: '25.00', taker_side: 'yes', ts: Math.floor(Date.now() / 1000) } })));
    expect(rec._test.bufferedPrints()).toBe(1);
    expect(rec.getHealth().tape.prints).toBe(1);
    rec.stop();
  });

  it('a roll reopens the tape socket on the new window pair (a fresh connection, as for the book)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:10:00Z'));
    const { rec, books, tapes } = recorder();
    await rec._test.connect();
    books[0].fire('open');
    tapes[0].fire('open');
    vi.setSystemTime(Date.parse('2026-12-22T14:15:02Z'));
    rec._test.roll([
      { ...fifteenMinTicker('KXBTC15M', Date.parse('2026-12-22T14:30:00Z')), closeMs: Date.parse('2026-12-22T14:30:00Z'), series: 'KXBTC15M', commodity: 'btc' },
      { ...fifteenMinTicker('KXBTC15M', Date.parse('2026-12-22T14:45:00Z')), closeMs: Date.parse('2026-12-22T14:45:00Z'), series: 'KXBTC15M', commodity: 'btc' },
    ]);
    await settle();
    expect(tapes.length).toBe(2);
    expect(tapes[0].closed).toBe(true);
    tapes[1].fire('open');
    expect(tapes[1].sent.filter((c) => c.cmd === 'subscribe').map((c) => c.params.market_tickers)).toEqual([['KXBTC15M-26DEC220930-30'], ['KXBTC15M-26DEC220945-45']]);
    rec.stop();
  });

  it('off by default: one socket carries both channels (the metals recorder and every existing test)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:10:00Z'));
    const socks = [];
    const rec = createFifteenMinCapture({
      name: 'one', feedTag: 't_one', seriesList: BTC, killSwitch: 'T_ONE_OFF', label: 'O', healthPath: 'o',
      openSocket: () => { const s = fakeSocket(); socks.push(s); return s; },
    });
    await rec._test.connect();
    socks[0].fire('open');
    expect(socks.length).toBe(1);
    expect(socks[0].sent.filter((c) => c.cmd === 'subscribe').map((c) => c.params.channels)[0]).toEqual(['orderbook_delta', 'trade']);
    expect(rec.getHealth().tape).toBeUndefined();
    rec.stop();
  });
});
