// KXWTI15M release-hour book capture (prediction-marketspicks handoffs/OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09.md A3).
//
// Why: the A2 study priced Kalshi's 15-minute oil windows around the weekly EIA petroleum report from 1-minute
// candles — the price at each minute's CLOSE, with no size and nothing about seconds 1–10. The private paper lanes
// (A4, graded in SQL by grade_wti15m_release_lanes) need the first ask actually on the book, with its size.
//
// What: on an EIA release day, the windows opening R−15 … R+45 (R = the release time from `release_calendar`), and
// on that week's other weekdays the same clock (is_control). Kalshi WebSocket `orderbook_delta` on ITS OWN socket —
// never a faster REST poll (the 15-minute metals engine already logged 429s on REST, handoff §2 M10). Sampled from
// the in-memory book once a second for a window's first 60 s, every 5 s after; ~230 rows a window into
// `wti15m_release_book`. Connects only for the capture and disconnects after the last window.
//
// Not a required feed and not on /health's feed list (B1's DONE check needs that list unchanged): it logs. A failed
// calendar read means no capture and a log line saying so. Research capture only — nothing prices off it, nothing is
// public. Off switch: WTI_RELEASE_RECORDER=0.

import WebSocket from 'ws';
import { authHeaders, KALSHI_WS_URL, KALSHI_WS_PATH } from './kalshi-auth.js';
import { emptyBook, applySnapshot, applyDelta, bookTop } from './kalshi-btc15m.js';
import { getClient } from '../delivery/supabase.js';

export const SERIES = 'KXWTI15M';
export const OFFSETS_MIN = [-15, 0, 15, 30, 45];
const WINDOW_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const FAST_FOR_MS = 60_000; // 1 s sampling for a window's first minute
const FAST_EVERY_MS = 1_000;
const SLOW_EVERY_MS = 5_000;
const CONNECT_LEAD_MS = 90_000;
const FLUSH_EVERY_MS = 10_000;

// ── pure helpers (exported for tests) ─────────────────────────────────────────

function etParts(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: '2-digit', month: 'numeric', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
    }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  return p;
}

/** ET calendar date (YYYY-MM-DD) of an instant. */
export function etDate(ms) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  return p; // en-CA formats as YYYY-MM-DD
}

/** KXWTI15M tickers are named by the ET close: KXWTI15M-26DEC021045, market suffix = the close minute. */
export function wti15mTicker(closeMs) {
  const p = etParts(closeMs);
  const event = `${SERIES}-${p.year}${MON[Number(p.month) - 1]}${p.day}${p.hour}${p.minute}`;
  return { event, market: `${event}-${p.minute}` };
}

/**
 * The capture plan for the ET day containing `nowMs`, given the eia_petroleum release instants (ms). A release day
 * captures its own windows; another weekday of the same ET week (Mon–Fri) captures the same clock as a control.
 * Returns [] on weekends and in weeks with no release.
 */
export function planForDay(nowMs, releasesMs) {
  const day = etDate(nowMs);
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(etParts(nowMs).weekday) + 1;
  if (dow > 5) return [];
  const today = releasesMs.find((r) => etDate(r) === day);
  let anchor = today ?? null;
  let isControl = false;
  if (anchor == null) {
    // Same ISO week (Mon–Fri) release: shift its clock to today.
    const wk = releasesMs.find((r) => {
      const rd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(etParts(r).weekday) + 1;
      return rd <= 5 && Math.abs(r - nowMs) < 7 * DAY_MS && etDate(r - (rd - 1) * DAY_MS) === etDate(nowMs - (dow - 1) * DAY_MS);
    });
    if (wk == null) return [];
    const rd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(etParts(wk).weekday) + 1;
    anchor = wk + (dow - rd) * DAY_MS;
    isControl = true;
  }
  return OFFSETS_MIN.map((off) => {
    const openMs = anchor + off * 60_000;
    const closeMs = openMs + WINDOW_MS;
    return { ...wti15mTicker(closeMs), openMs, closeMs, offsetMin: off, releaseAt: new Date(anchor).toISOString(), isControl };
  });
}

/** Sample now? Once a second in a window's first minute, every 5 s after. */
export function dueForSample(openMs, lastSampleMs, nowMs) {
  if (lastSampleMs == null) return true;
  const every = nowMs - openMs < FAST_FOR_MS ? FAST_EVERY_MS : SLOW_EVERY_MS;
  return nowMs - lastSampleMs >= every - 50;
}

/** One stored row from the in-memory book. Cents; a missing side stays null. */
export function sampleRow(w, book, nowMs) {
  const top = bookTop(book);
  const c = (x) => (x == null ? null : Math.round(x * 100));
  return {
    event_ticker: w.event,
    window_close_at: new Date(w.closeMs).toISOString(),
    observed_at: new Date(nowMs).toISOString(),
    tau_s: Math.round((w.closeMs - nowMs) / 1000),
    yes_bid_c: c(top.yesBid),
    yes_ask_c: c(top.yesAsk),
    yes_bid_qty: top.bidSize ?? null,
    yes_ask_qty: top.askSize ?? null,
    release_kind: 'eia_petroleum',
    is_control: w.isControl,
    release_at: w.releaseAt,
    offset_min: w.offsetMin,
  };
}

// ── runtime ───────────────────────────────────────────────────────────────────

let stopRequested = false;
let dayTimer = null;

async function loadReleases(nowMs) {
  const { data, error } = await getClient()
    .from('release_calendar')
    .select('release_at')
    .eq('kind', 'eia_petroleum')
    .gte('release_at', new Date(nowMs - 8 * DAY_MS).toISOString())
    .lte('release_at', new Date(nowMs + 8 * DAY_MS).toISOString())
    .order('release_at');
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => Date.parse(r.release_at));
}

async function flush(buf) {
  if (!buf.length) return;
  const rows = buf.splice(0, buf.length);
  const { error } = await getClient().from('wti15m_release_book').upsert(rows, { onConflict: 'event_ticker,observed_at', ignoreDuplicates: true });
  if (error) console.warn(`[wti15m-release] insert failed (${rows.length} rows): ${error.message}`);
}

/** Capture one day's plan end to end on its own socket; resolves after the last window closes. */
async function captureDay(plan) {
  const books = new Map(plan.map((w) => [w.market, emptyBook()]));
  const last = new Map();
  const buf = [];
  let ws = null;
  let lastSeq = new Map();
  let connected = false;

  const connect = () => {
    if (stopRequested) return;
    ws = new WebSocket(KALSHI_WS_URL, { headers: authHeaders('GET', KALSHI_WS_PATH) });
    ws.on('open', () => {
      connected = true;
      ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['orderbook_delta'], market_tickers: plan.map((w) => w.market) } }));
      console.log(`[wti15m-release] subscribed orderbook_delta on ${plan.map((w) => w.market).join(', ')}`);
    });
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.sid != null && m.seq != null) {
        const prev = lastSeq.get(m.sid);
        lastSeq.set(m.sid, m.seq);
        if (prev != null && m.seq !== prev + 1) {
          console.warn(`[wti15m-release] seq gap sid=${m.sid} ${prev}→${m.seq}; resubscribing`);
          for (const b of books.values()) b.ready = false;
          lastSeq = new Map();
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
      }
      const msg = m.msg;
      if (!msg) return;
      if (m.type === 'orderbook_snapshot') { const b = books.get(msg.market_ticker); if (b) applySnapshot(b, msg); }
      else if (m.type === 'orderbook_delta') { const b = books.get(msg.market_ticker); if (b?.ready) applyDelta(b, msg); }
      else if (m.type === 'error') console.warn('[wti15m-release] error message', JSON.stringify(m).slice(0, 240));
    });
    ws.on('close', () => {
      connected = false;
      ws = null;
      if (!stopRequested && Date.now() < plan.at(-1).closeMs) setTimeout(connect, 1_000);
    });
    ws.on('error', (err) => console.warn('[wti15m-release] socket error', err?.message || err));
  };

  connect();
  const flushTimer = setInterval(() => { flush(buf).catch(() => {}); }, FLUSH_EVERY_MS);
  await new Promise((resolve) => {
    const tick = setInterval(() => {
      const now = Date.now();
      for (const w of plan) {
        if (now < w.openMs || now >= w.closeMs) continue;
        const b = books.get(w.market);
        if (!connected || !b?.ready) continue;
        if (!dueForSample(w.openMs, last.get(w.market), now)) continue;
        last.set(w.market, now);
        buf.push(sampleRow(w, b, now));
      }
      if (now >= plan.at(-1).closeMs + 2_000 || stopRequested) {
        clearInterval(tick);
        resolve();
      }
    }, 250);
  });
  clearInterval(flushTimer);
  await flush(buf);
  stopRequested || console.log(`[wti15m-release] capture done (${plan.length} windows, control=${plan[0].isControl})`);
  if (ws) { ws.removeAllListeners(); try { ws.close(); } catch { /* ignore */ } }
}

async function planToday() {
  if (stopRequested) return;
  const now = Date.now();
  let plan = [];
  try {
    plan = planForDay(now, await loadReleases(now));
  } catch (err) {
    console.warn(`[wti15m-release] release_calendar read failed — no capture today: ${err?.message || err}`);
  }
  const upcoming = plan.filter((w) => w.closeMs > now);
  if (upcoming.length) {
    const startIn = Math.max(0, upcoming[0].openMs - CONNECT_LEAD_MS - now);
    console.log(`[wti15m-release] ${upcoming[0].isControl ? 'control' : 'release'} capture planned: ${upcoming.map((w) => w.market).join(', ')} (starts in ${Math.round(startIn / 1000)}s)`);
    setTimeout(() => { captureDay(upcoming).catch((err) => console.warn('[wti15m-release] capture failed', err?.message || err)); }, startIn);
  }
  // Re-plan just after the next ET midnight.
  const nextMidnight = Date.parse(`${etDate(now + DAY_MS)}T00:05:00-05:00`);
  dayTimer = setTimeout(planToday, Math.max(60_000, nextMidnight - now));
}

export function startWtiReleaseRecorder() {
  if (process.env.WTI_RELEASE_RECORDER === '0') {
    console.log('[wti15m-release] disabled (WTI_RELEASE_RECORDER=0)');
    return;
  }
  stopRequested = false;
  planToday();
}

export function stopWtiReleaseRecorder() {
  stopRequested = true;
  if (dayTimer) clearTimeout(dayTimer);
}
