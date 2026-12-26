// Polymarket US bitcoin trade tape — BTC_MAKER_BUCKETS_2026-12-26 U4 (site repo).
//
// What it writes: poly_us_updown_trades_10s — one row per (market, 10 s bucket, taker side) for the CURRENT bitcoin
// 5-minute and 15-minute windows: prints, contracts, contract-weighted VWAP, min / max Up ("long") price. The same
// shape as fifteen_min_trades_10s, so the maker fill model (handoff §6) can run on Polymarket US too. Until this
// exists the Polymarket US maker numbers are worst-case book-only fills (handoff §3.7).
//
// Source: the authenticated markets WebSocket, SUBSCRIPTION_TYPE_TRADE (docs.polymarket.us/api-reference/websocket/
// markets, read 2026-12-26). It needs an API key; the public REST gateway has no trade list (/trades 404s).
//
// ⛔ Credentials: its OWN Fly secrets POLYUS_TAPE_KEY_ID / POLYUS_TAPE_SECRET_KEY (a read-only key is enough). Never
// the bot's trading key copied over by a session. No secrets ⇒ the recorder stays idle and /health says so.
// Format: the docs disagree on case (camelCase on the markets page, snake_case on the overview) and show quantity in
// "USD", so parsing is tolerant (parseTradeMessage) and the first unrecognised message is kept on /health
// (lastUnknown) to confirm the live shape. Taker side → Up/Down: BUY_LONG or SELL_SHORT = took Up ('yes'),
// SELL_LONG or BUY_SHORT = took Down ('no'); price is the Up price (the book is quoted on the long side).
// POLY_US_TRADES_ENABLED=0 switches it off without a redeploy.

import crypto from 'node:crypto';
import { getClient } from '../delivery/supabase.js';
import { registerFeed, setFeedStatus } from '../observability/health.js';
import { aggregateTrades } from './kalshi-btc15m.js';
import { currentBtcMarkets } from './polymarket-us-updown.js';

export const FEED = 'poly_us_trades';
const WS_URL = (process.env.POLY_US_API_BASE || 'https://api.polymarket.us').replace(/^http/, 'ws');
const WS_PATH = '/v1/ws/markets';
const FLUSH_MS = 15_000;
const SYNC_MS = 5_000;
const SILENT_MS = 3 * 60_000;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function tapeCredentials(env = process.env) {
  const keyId = (env.POLYUS_TAPE_KEY_ID || '').trim();
  const secret = (env.POLYUS_TAPE_SECRET_KEY || '').trim();
  return keyId && secret ? { keyId, secret } : null;
}

/** X-PM-* headers: base64 Ed25519 signature of `${ms}GET${path}` with the portal's 32- or 64-byte secret's seed. */
export function signHeaders(creds, path = WS_PATH, nowMs = Date.now()) {
  const raw = Buffer.from(creds.secret, 'base64');
  if (raw.length !== 32 && raw.length !== 64) throw new Error(`POLYUS_TAPE_SECRET_KEY must decode to 32 or 64 bytes (got ${raw.length})`);
  const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const ts = String(Math.floor(nowMs));
  const sig = crypto.sign(null, Buffer.from(`${ts}GET${path}`, 'utf8'), key).toString('base64');
  return { 'X-PM-Access-Key': creds.keyId, 'X-PM-Timestamp': ts, 'X-PM-Signature': sig };
}

const num = (v) => {
  const x = typeof v === 'object' && v !== null ? Number(v.value ?? v.amount) : Number(v);
  return Number.isFinite(x) ? x : null;
};
const pick = (o, ...ks) => { for (const k of ks) if (o && o[k] != null) return o[k]; return null; };

/** 'yes' when the taker took Up, 'no' when Down, null when unreadable. */
export function takerUpDown(taker) {
  const intent = String(pick(taker, 'intent', 'orderIntent', 'order_intent') ?? '').toUpperCase();
  if (intent.endsWith('BUY_LONG') || intent.endsWith('SELL_SHORT')) return 'yes';
  if (intent.endsWith('SELL_LONG') || intent.endsWith('BUY_SHORT')) return 'no';
  return null;
}

/** One message → raw prints { market_ticker: slug, ts, yes_price (dollars), count, taker_side }. Tolerant of case. */
export function parseTradeMessage(msg) {
  const list = [];
  const t = pick(msg, 'trade', 'trades', 'trade_update', 'tradeUpdate');
  for (const x of Array.isArray(t) ? t : t ? [t] : []) {
    const slug = pick(x, 'marketSlug', 'market_slug');
    let price = num(pick(x, 'price', 'px'));
    const qty = num(pick(x, 'quantity', 'qty', 'size'));
    const time = pick(x, 'tradeTime', 'trade_time', 'transactTime', 'time');
    const side = takerUpDown(pick(x, 'taker') ?? {});
    if (!slug || price == null || qty == null || !time || !side) continue;
    if (price > 1) price = price / 100; // cents → dollars, if ever sent that way
    const ms = typeof time === 'number' ? (time > 1e12 ? time : time * 1000) : Date.parse(time);
    if (!Number.isFinite(ms) || price <= 0 || price >= 1 || qty <= 0) continue;
    list.push({ market_ticker: slug, event_ticker: slug, commodity: 'btc', ts: new Date(ms).toISOString(), yes_price: price, count: qty, taker_side: side });
  }
  return list;
}

/** aggregateTrades rows → poly_us_updown_trades_10s rows. */
export function toTapeRows(rows, horizonOf) {
  return rows.map((r) => ({
    market_slug: r.market_ticker,
    coin: 'btc',
    horizon: horizonOf(r.market_ticker),
    bucket_at: r.bucket_at,
    taker_side: r.taker_side,
    prints: r.prints,
    contracts: r.contracts,
    vwap: r.vwap,
    min_price: r.min_price,
    max_price: r.max_price,
  }));
}

export function createPolyUsTradeTape({
  enabled = () => process.env.POLY_US_TRADES_ENABLED !== '0',
  creds = () => tapeCredentials(),
  markets = () => currentBtcMarkets(),
  openSocket = (headers) => new WebSocket(`${WS_URL}${WS_PATH}`, { headers }),
  insert = async (rows) => {
    const { error } = await getClient().from('poly_us_updown_trades_10s').upsert(rows, { onConflict: 'market_slug,bucket_at,taker_side', ignoreDuplicates: true });
    if (error) throw new Error(`poly_us_updown_trades_10s: ${error.message}`);
  },
} = {}) {
  let ws = null, key = '', buf = [], retry = [], timers = [], lastMsgAt = 0, attempts = 0, reconnectAt = 0, reqId = 0;
  const horizon = new Map();
  const stats = { state: 'idle', opens: 0, prints: 0, rowsInserted: 0, lastInsertAt: null, lastError: null, lastUnknown: null, subscribed: [] };

  function close() {
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
    ws = null;
  }

  function open(list) {
    close();
    const c = creds();
    if (!c) { stats.state = 'no credentials (POLYUS_TAPE_KEY_ID / POLYUS_TAPE_SECRET_KEY)'; key = ''; return; }
    let headers;
    try { headers = signHeaders(c); } catch (e) { stats.state = 'bad credentials'; stats.lastError = String(e.message); return; }
    key = list.map((m) => m.slug).join(',');
    stats.opens += 1;
    stats.subscribed = list.map((m) => m.slug);
    lastMsgAt = Date.now();
    const sock = openSocket(headers);
    ws = sock;
    sock.addEventListener('open', () => {
      if (ws !== sock) return;
      attempts = 0;
      stats.state = 'connected';
      sock.send(JSON.stringify({ subscribe: { requestId: `tape-${++reqId}`, subscriptionType: 'SUBSCRIPTION_TYPE_TRADE', marketSlugs: list.map((m) => m.slug) } }));
    });
    sock.addEventListener('message', (ev) => {
      if (ws !== sock) return;
      lastMsgAt = Date.now();
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg && 'error' in msg) { stats.lastError = JSON.stringify(msg).slice(0, 240); return; }
      const prints = parseTradeMessage(msg);
      if (prints.length) { buf.push(...prints); stats.prints += prints.length; }
      else if (!stats.lastUnknown && !('subscribe' in (msg ?? {})) && !('heartbeat' in (msg ?? {}))) stats.lastUnknown = JSON.stringify(msg).slice(0, 400);
    });
    sock.addEventListener('close', () => {
      if (ws !== sock) return;
      ws = null; key = ''; stats.state = 'closed';
      attempts += 1;
      reconnectAt = Date.now() + Math.min(30_000, 500 * 2 ** attempts);
    });
    sock.addEventListener('error', () => { /* close follows */ });
  }

  function sync() {
    if (!enabled()) { close(); stats.state = 'disabled (POLY_US_TRADES_ENABLED=0)'; return; }
    const list = markets();
    for (const m of list) horizon.set(m.slug, m.horizon);
    const want = list.map((m) => m.slug).join(',');
    if (!want) { close(); key = ''; return; }
    const silent = ws && Date.now() - lastMsgAt > SILENT_MS;
    if ((want !== key || silent || !ws) && Date.now() >= reconnectAt) open(list);
  }

  async function flush() {
    const { rows, pending } = aggregateTrades(buf, Date.now());
    buf = pending;
    const out = retry.concat(toTapeRows(rows, (s) => horizon.get(s) ?? null));
    retry = [];
    if (!out.length) return;
    try {
      await insert(out);
      stats.rowsInserted += out.length;
      stats.lastInsertAt = new Date().toISOString();
    } catch (e) {
      stats.lastError = String(e.message).slice(0, 240);
      retry = out.slice(-2000);
    }
  }

  return {
    start() {
      registerFeed(FEED);
      setFeedStatus(FEED, { required: false });
      timers.push(setInterval(sync, SYNC_MS), setInterval(() => { flush(); }, FLUSH_MS));
      sync();
    },
    stop() { for (const t of timers) clearInterval(t); timers = []; close(); },
    health: () => ({ ...stats, buffered: buf.length, retry: retry.length, silentMs: ws ? Date.now() - lastMsgAt : null }),
    _test: { sync, flush, get ws() { return ws; } },
  };
}

const tape = createPolyUsTradeTape();
export const startPolyUsTradeTape = () => tape.start();
export const getPolyUsTradeTapeHealth = () => tape.health();
