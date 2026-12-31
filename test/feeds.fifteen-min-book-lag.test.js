// 2026-12-28: the recorded bitcoin book ran 7–10 minutes behind the market with no gap, no error and a tight
// spread, because the raw delta stream queues when the market outruns it. Pinned here: the book is subscribed
// conflated; Kalshi's seq-bearing `ok` replies are not gaps; a late book is neither stored nor served.
import { describe, it, expect, vi, afterEach } from 'vitest';
import WebSocket from 'ws';
import { postBotLog } from '../src/delivery/discord.js';
import { createFifteenMinCapture, fifteenMinTicker, windowPairs, BOOK_MAX_LAG_MS, BOOK_UPDATE_INTERVAL_MS } from '../src/feeds/kalshi-btc15m.js';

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
    readyState: WebSocket.OPEN, sent: [],
    send: (s) => sock.sent.push(JSON.parse(s)),
    on: (ev, fn) => { handlers[ev] = fn; },
    removeAllListeners: () => {}, close: () => {},
    fire: (ev, ...a) => handlers[ev]?.(...a),
  };
  return sock;
}

const NOW = Date.parse('2026-12-28T18:00:10Z');
const live = fifteenMinTicker('KXBTC15M', Date.parse('2026-12-28T18:15:00Z')).market;

async function recorder(opts = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const socks = [];
  const rec = createFifteenMinCapture({
    name: 'lag', feedTag: 't_lag', seriesList: [{ series: 'KXBTC15M', commodity: 'btc' }], killSwitch: 'T_LAG_OFF', label: 'L', healthPath: 'l', ...opts,
    openSocket: () => { const s = fakeSocket(); socks.push(s); return s; },
  });
  await rec._test.connect();
  socks[0].fire('open');
  return { rec, socks };
}
const snapshot = (sentAt, seq = 1) => ({
  type: 'orderbook_snapshot', sid: 1, seq, sending_ts_ms: sentAt,
  msg: { market_ticker: live, yes_dollars_fp: [['0.6000', '10.00']], no_dollars_fp: [['0.3900', '10.00']] },
});
afterEach(() => vi.useRealTimers());

describe('book delay', () => {
  it('every book subscribe asks for the conflated feed', async () => {
    const { rec, socks } = await recorder();
    const subs = socks[0].sent.filter((c) => c.cmd === 'subscribe');
    expect(subs).toHaveLength(2);
    for (const c of subs) expect(c.params.update_interval_ms).toBe(BOOK_UPDATE_INTERVAL_MS);
    rec.stop();
  });

  it("an `ok` reply uses up a seq: 1 → ok 2,3,4 → 5 is not a gap, a real hole still is", async () => {
    const { rec } = await recorder();
    rec._test.onMessage(snapshot(NOW));
    for (const seq of [2, 3, 4]) rec._test.onMessage({ type: 'ok', id: 100 + seq, sid: 1, seq, msg: { market_tickers: [live] } });
    const delta = (seq) => ({ type: 'orderbook_delta', sid: 1, seq, sending_ts_ms: NOW, msg: { market_ticker: live, side: 'yes', price_dollars: '0.6000', delta_fp: '1.00' } });
    rec._test.onMessage(delta(5));
    expect(rec.getHealth().seqGapReconnects).toBe(0);
    rec._test.onMessage(delta(7));
    expect(rec.getHealth().seqGapReconnects).toBe(1);
    rec.stop();
  });

  it('a current book is stored and served', async () => {
    const { rec, socks } = await recorder();
    rec._test.onMessage(snapshot(NOW - 800));
    rec._test.sampleOnce();
    expect(rec.getHealth()).toMatchObject({ bookLagMs: 800, laggedSamples: 0, buffered: { book: 1 } });
    expect(rec.getLiveTop(live)).toMatchObject({ yesBid: 60, yesAsk: 61 });
    expect(socks).toHaveLength(1);
    rec.stop();
  });

  it('a late book is a gap, not a price: nothing stored or served, one fresh connection', async () => {
    const { rec, socks } = await recorder();
    rec._test.onMessage(snapshot(NOW - BOOK_MAX_LAG_MS - 1));
    expect(rec.getLiveTop(live)).toBeNull();
    rec._test.sampleOnce();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(rec.getHealth()).toMatchObject({ laggedSamples: 1, resubscribes: 1, buffered: { book: 0 } });
    expect(socks).toHaveLength(2);
    expect(rec.getHealth().bookLagMs).toBeNull(); // the new connection starts clean
    rec.stop();
  });

  it('a thin window is one alert, a second thin one is silent, a full one says it caught up', async () => {
    postBotLog.mockClear();
    const { rec } = await recorder({ thinWindowAlert: true });
    const run = (closeIso, rows) => {
      const closeMs = Date.parse(closeIso);
      const market = fifteenMinTicker('KXBTC15M', closeMs).market;
      rec._test.sampleOnce(); // before the open: starts the count
      let seq = 0;
      for (let i = 0; i < 180; i++) {
        vi.setSystemTime(closeMs - 900_000 + i * 5_000);
        const sent = i < rows ? Date.now() : Date.now() - BOOK_MAX_LAG_MS - 1;
        const m = snapshot(sent, ++seq);
        rec._test.onMessage({ ...m, sid: closeMs, msg: { ...m.msg, market_ticker: market } });
        rec._test.sampleOnce();
      }
      return market;
    };
    const roll = (iso) => { vi.setSystemTime(Date.parse(iso)); rec._test.roll?.(windowPairs([{ series: 'KXBTC15M', commodity: 'btc' }], Date.now())); rec._test.sampleOnce(); };
    // The window already open at boot is never judged.
    roll('2026-12-28T18:15:00Z');
    expect(rec.getHealth().lastWindowRows).toEqual({});
    expect(postBotLog).not.toHaveBeenCalled();
    for (const [close, rows, calls] of [['2026-12-28T18:30:00Z', 40, 1], ['2026-12-28T18:45:00Z', 40, 1], ['2026-12-28T19:00:00Z', 180, 2]]) {
      const market = run(close, rows);
      roll(close);
      expect(rec.getHealth().lastWindowRows.KXBTC15M).toEqual({ market, rows });
      expect(postBotLog).toHaveBeenCalledTimes(calls);
    }
    expect(postBotLog.mock.calls[0][0]).toMatch(/stored 40 of 180/);
    expect(postBotLog.mock.calls[1][0]).toMatch(/caught up/);
    rec.stop();
  });
});
