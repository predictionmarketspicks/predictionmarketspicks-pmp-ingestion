// BRAND_STATUS_ACTIONS_2026-12-22 U1b (site repo): the next 15-minute window must stream after a rollover.
// Measured cause: subscriptions added to an aged connection (update_subscription, and — corrected after the
// first deploy — a plain per-market subscribe too) stream nothing once their market opens; what a fresh
// connection subscribes in its first seconds does. So every roll is a fresh connection; a 429 on the listing at
// the rollover still subscribes the next window; a live window silent 45 s after its open gets a fresh
// connection (at most once a minute); update_subscription is never sent.
import { describe, it, expect, vi, afterEach } from 'vitest';
import WebSocket from 'ws';
import { createFifteenMinCapture, fifteenMinTicker, METALS_CAPTURE_SERIES } from '../src/feeds/kalshi-btc15m.js';

vi.mock('../src/delivery/supabase.js', () => ({
  insertFifteenMinBookRows: vi.fn(async () => {}),
  insertFifteenMinTrades: vi.fn(async () => {}),
  insertFifteenMinFirstTouch: vi.fn(async () => {}),
  insertBtc15mLockObs: vi.fn(async () => {}),
}));
vi.mock('../src/delivery/discord.js', () => ({ postBotLog: vi.fn(async () => {}) }));

function fakeSocket() {
  const handlers = {};
  const sent = [];
  const sock = {
    readyState: WebSocket.OPEN,
    sent,
    send: (s) => sent.push(JSON.parse(s)),
    on: (ev, fn) => { handlers[ev] = fn; },
    removeAllListeners: () => {},
    close: () => {},
    fire: (ev, ...a) => handlers[ev]?.(...a),
  };
  return sock;
}

const GOLD = [{ series: 'KXGOLD15M', commodity: 'gold' }];
const tick = (series, closeIso) => fifteenMinTicker(series, Date.parse(closeIso)).market;
const subscribes = (sock) => sock.sent.filter((c) => c.cmd === 'subscribe').map((c) => c.params.market_tickers);
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

afterEach(() => vi.useRealTimers());

describe('rollover (U1b)', () => {
  it('listing 429 at the rollover → the next window is still subscribed, with its own subscribe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T13:50:00Z')); // 8:50 AM ET, gold window closing 09:00 ET live
    const sock = fakeSocket();
    let calls = 0;
    const fetchListed = async (series, nowMs) => {
      calls += 1;
      if (calls === 1) return new Set([tick(series, '2026-12-22T14:00:00Z'), tick(series, '2026-12-22T14:15:00Z')]);
      throw new Error(`kalshi ${series} HTTP 429`); // every call at the rollover fails
    };
    const rec = createFifteenMinCapture({
      name: 't', feedTag: 't_roll', seriesList: GOLD, killSwitch: 'T_ROLL_OFF', listedOnly: true, label: 'T', healthPath: 't',
      fetchListed, openSocket: () => sock, sleep: async () => {},
    });
    await rec._test.connect();
    sock.fire('open');
    expect(subscribes(sock)).toEqual([[tick('KXGOLD15M', '2026-12-22T14:00:00Z')], [tick('KXGOLD15M', '2026-12-22T14:15:00Z')]]);
    sock.fire('message', Buffer.from(JSON.stringify({ id: sock.sent[0].id, type: 'subscribed', msg: { channel: 'orderbook_delta', sid: 1 } })));

    vi.setSystemTime(Date.parse('2026-12-22T14:00:02Z')); // the rollover, listing now 429s (3 retries too)
    await rec._test.reconcile();
    expect(calls).toBe(1 + 4); // first call + 3 retries
    const next = tick('KXGOLD15M', '2026-12-22T14:30:00Z');
    expect(rec.getHealth().markets).toEqual([tick('KXGOLD15M', '2026-12-22T14:15:00Z'), next]);
    // a fresh connection subscribes the new pair, the constructed next window included
    await flush();
    sock.fire('open');
    expect(subscribes(sock).slice(-2)).toEqual([[tick('KXGOLD15M', '2026-12-22T14:15:00Z')], [next]]);
    expect(sock.sent.some((c) => c.cmd === 'update_subscription')).toBe(false);
    rec.stop();
  });

  it('bitcoin (always-on) rolls onto a fresh connection, never update_subscription', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:10:00Z'));
    const sock = fakeSocket();
    let opened = 0;
    const rec = createFifteenMinCapture({
      name: 'b', feedTag: 't_btc', seriesList: [{ series: 'KXBTC15M', commodity: 'btc' }], killSwitch: 'T_BTC_OFF', label: 'B', healthPath: 'b',
      openSocket: () => { opened += 1; return sock; },
    });
    await rec._test.connect();
    sock.fire('open');
    expect(subscribes(sock)).toHaveLength(2);
    vi.setSystemTime(Date.parse('2026-12-22T14:15:02Z'));
    rec._test.roll([
      { ...fifteenMinTicker('KXBTC15M', Date.parse('2026-12-22T14:30:00Z')), closeMs: Date.parse('2026-12-22T14:30:00Z'), series: 'KXBTC15M', commodity: 'btc' },
      { ...fifteenMinTicker('KXBTC15M', Date.parse('2026-12-22T14:45:00Z')), closeMs: Date.parse('2026-12-22T14:45:00Z'), series: 'KXBTC15M', commodity: 'btc' },
    ]);
    await flush();
    expect(opened).toBe(2);
    sock.fire('open');
    expect(subscribes(sock).slice(-2)).toEqual([['KXBTC15M-26DEC220930-30'], ['KXBTC15M-26DEC220945-45']]);
    expect(sock.sent.some((c) => c.cmd === 'update_subscription')).toBe(false);
    rec.stop();
  });

  it('a live window with no stored row 45 s after its open gets a fresh connection; rolloverGapMs reports the open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:15:00Z'));
    const sock = fakeSocket();
    let opened = 0;
    const rec = createFifteenMinCapture({
      name: 'h', feedTag: 't_heal', seriesList: [{ series: 'KXBTC15M', commodity: 'btc' }], killSwitch: 'T_HEAL_OFF', label: 'H', healthPath: 'h',
      openSocket: () => { opened += 1; return sock; },
    });
    await rec._test.connect();
    sock.fire('open');
    const live = 'KXBTC15M-26DEC220930-30';
    const first = sock.sent.find((c) => c.cmd === 'subscribe' && c.params.market_tickers[0] === live);
    // an empty snapshot, then silence — the failure seen on 2026-12-22
    rec._test.onMessage({ id: first.id, type: 'subscribed', msg: { channel: 'orderbook_delta', sid: 7 } });
    rec._test.onMessage({ type: 'orderbook_snapshot', sid: 7, seq: 1, msg: { market_ticker: live } });
    vi.setSystemTime(Date.parse('2026-12-22T14:15:46Z'));
    rec._test.sampleOnce();
    await flush();
    expect(opened).toBe(2);
    expect(rec.getHealth().resubscribes).toBe(1);
    sock.fire('open');
    const again = sock.sent.filter((c) => c.cmd === 'subscribe' && c.params.market_tickers[0] === live);
    expect(again).toHaveLength(2);
    // a second silent second does not open another connection inside the minute
    vi.setSystemTime(Date.parse('2026-12-22T14:15:47Z'));
    rec._test.sampleOnce();
    await flush();
    expect(opened).toBe(2);
    // the fresh snapshot carries the book → the first row is stored and the gap is reported
    rec._test.onMessage({ id: again[1].id, type: 'subscribed', msg: { channel: 'orderbook_delta', sid: 9 } });
    rec._test.onMessage({ type: 'orderbook_snapshot', sid: 9, seq: 1, msg: { market_ticker: live, yes_dollars_fp: [['0.40', '10']], no_dollars_fp: [['0.55', '12']] } });
    vi.setSystemTime(Date.parse('2026-12-22T14:15:50Z'));
    rec._test.sampleOnce();
    expect(rec.getHealth().rolloverGapMs.KXBTC15M).toEqual({ market: live, ms: 50_000 });
    rec.stop();
  });

  it('a refused subscribe is retried at the market\'s open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-22T14:05:00Z'));
    const sock = fakeSocket();
    const rec = createFifteenMinCapture({
      name: 'r', feedTag: 't_retry', seriesList: METALS_CAPTURE_SERIES.slice(0, 1), killSwitch: 'T_RETRY_OFF', label: 'R', healthPath: 'r',
      openSocket: () => sock,
    });
    await rec._test.connect();
    sock.fire('open');
    const next = 'KXGOLD15M-26DEC220930-30'; // opens 14:15Z
    const cmd = sock.sent.find((c) => c.cmd === 'subscribe' && c.params.market_tickers[0] === next);
    rec._test.onMessage({ id: cmd.id, type: 'error', msg: { code: 8, msg: 'market not found' } });
    expect(rec.getHealth().lastSubscribeError?.market).toBe(next);
    vi.advanceTimersByTime(10 * 60_000 + 1_000); // still before 14:15:02
    expect(sock.sent.filter((c) => c.cmd === 'subscribe' && c.params.market_tickers[0] === next)).toHaveLength(1);
    vi.advanceTimersByTime(2_000); // 14:15:03
    expect(sock.sent.filter((c) => c.cmd === 'subscribe' && c.params.market_tickers[0] === next)).toHaveLength(2);
    rec.stop();
  });
});
