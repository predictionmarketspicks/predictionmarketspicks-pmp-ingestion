// metals-15m loop timing — GOLD_EDGE_15M_A_PLUS B1 + SILVER U2(a)(b), 2026-12-14.
//
// The contract: gold ticks on its own 5 s clock, silver/WTI on 15 s; nothing idles
// while a window is open or opens within 20 minutes; a failed run retries in 15 s
// (it used to sleep 5 minutes); observations and settle captures keep ~15 s.

import { describe, it, expect } from 'vitest';
import {
  nextDelayMs,
  captureDue,
  bumpQuality,
  formatQualityCounts,
  METALS,
  __test__,
} from '../src/engine/metals-15m.js';
import { pollIntervalMs, shouldSampleVol } from '../src/feeds/pyth.js';

const { ACTIVE_INTERVAL_MS, GOLD_INTERVAL_MS, IDLE_INTERVAL_MS, RETRY_INTERVAL_MS, PRE_OPEN_WINDOW_MS } = __test__;
const NOW = Date.parse('2026-12-14T20:07:00Z');
const MIN = 60_000;

describe('per-metal clocks', () => {
  it('gold runs at 5 s, silver and WTI stay at 15 s', () => {
    expect(GOLD_INTERVAL_MS).toBe(5_000);
    expect(ACTIVE_INTERVAL_MS).toBe(15_000);
    expect(METALS.gold.activeIntervalMs).toBe(5_000);
    expect(METALS.silver.activeIntervalMs).toBe(15_000);
    expect(METALS.wti.activeIntervalMs).toBe(15_000);
  });
});

describe('nextDelayMs', () => {
  it('uses the metal\'s own active interval while a window is open', () => {
    expect(nextDelayMs({ outcome: 'active', activeMs: 5_000, now: NOW })).toBe(5_000);
    expect(nextDelayMs({ outcome: 'active', activeMs: 15_000, now: NOW })).toBe(15_000);
  });

  it('retries a failed run in 15 s — never the 5-minute idle', () => {
    expect(RETRY_INTERVAL_MS).toBe(15_000);
    expect(nextDelayMs({ outcome: 'error', activeMs: 5_000, now: NOW })).toBe(15_000);
    expect(nextDelayMs({ outcome: 'error', nextOpenMs: NOW + 3 * 3600_000, now: NOW })).toBe(15_000);
  });

  it('does not idle when the next window opens within 20 minutes', () => {
    expect(PRE_OPEN_WINDOW_MS).toBe(20 * MIN);
    for (const mins of [0.5, 5, 19.9, 20]) {
      expect(nextDelayMs({ outcome: 'between', nextOpenMs: NOW + mins * MIN, activeMs: 15_000, now: NOW })).toBe(15_000);
    }
    expect(nextDelayMs({ outcome: 'closed', nextOpenMs: NOW + 2 * MIN, activeMs: 5_000, now: NOW })).toBe(5_000);
  });

  it('idles when nothing is listed, but never sleeps past the 20-minute pre-open mark', () => {
    expect(IDLE_INTERVAL_MS).toBe(5 * MIN);
    expect(nextDelayMs({ outcome: 'closed', nextOpenMs: null, now: NOW })).toBe(5 * MIN);
    // next open 22 min out → wake at the 20-minute mark (2 min), not 5 min
    expect(nextDelayMs({ outcome: 'between', nextOpenMs: NOW + 22 * MIN, activeMs: 15_000, now: NOW })).toBe(2 * MIN);
    // next open 40 min out → plain idle
    expect(nextDelayMs({ outcome: 'between', nextOpenMs: NOW + 40 * MIN, activeMs: 15_000, now: NOW })).toBe(5 * MIN);
    // never shorter than the active interval
    expect(nextDelayMs({ outcome: 'between', nextOpenMs: NOW + 20 * MIN + 1_000, activeMs: 15_000, now: NOW })).toBe(15_000);
  });
});

describe('captureDue (observations + settle captures keep ~15 s)', () => {
  it('fires on the first tick and then every ~15 s at gold\'s 5 s tick', () => {
    let last = null;
    const fired = [];
    for (let t = 0; t <= 60_000; t += 5_000) {
      if (captureDue(last, t)) {
        fired.push(t);
        last = t;
      }
    }
    expect(fired).toEqual([0, 15_000, 30_000, 45_000, 60_000]);
  });

  it('absorbs timer jitter at silver\'s 15 s tick (no skipped capture)', () => {
    expect(captureDue(0, 14_400)).toBe(true);
    expect(captureDue(0, 10_000)).toBe(false);
  });
});

describe('quality counters (U2a)', () => {
  it('counts ticks by quality and observations per metal', () => {
    const c = {};
    bumpQuality(c, 'silver', 'ok', { observed: true });
    bumpQuality(c, 'silver', 'ok');
    bumpQuality(c, 'silver', 'stale_spot');
    bumpQuality(c, 'gold', 'error');
    expect(c.silver).toEqual({ ticks: 3, obs: 1, ok: 2, stale_spot: 1 });
    expect(c.gold).toEqual({ ticks: 1, obs: 0, error: 1 });
    const lines = formatQualityCounts(c);
    expect(lines).toContain('silver ticks=3 obs=1 ok=2 stale_spot=1');
    expect(lines).toContain('gold ticks=1 obs=0 error=1');
  });
});

describe('pyth poll + vol grid', () => {
  it('polls gold and silver every 5 s, everything else every 10 s', () => {
    expect(pollIntervalMs('XAU/USD')).toBe(5_000);
    expect(pollIntervalMs('XAG/USD')).toBe(5_000);
    expect(pollIntervalMs('SPY/USD')).toBe(10_000);
    expect(pollIntervalMs('WTI_PROXY/USD')).toBe(10_000);
  });

  it('keeps the vol sampler on its 10 s grid at a 5 s poll', () => {
    let last = null;
    const kept = [];
    // 5 s polls with ~120 ms of fetch latency drift each
    for (let i = 0, t = 0; i < 9; i++, t += 5_120) {
      if (shouldSampleVol(last, t)) {
        kept.push(t);
        last = t;
      }
    }
    expect(kept.length).toBe(5);
    for (let i = 1; i < kept.length; i++) {
      const dt = kept[i] - kept[i - 1];
      expect(dt).toBeGreaterThanOrEqual(9_500);
      expect(dt).toBeLessThan(11_000);
    }
  });

  it('samples the first print and rejects a non-finite timestamp', () => {
    expect(shouldSampleVol(null, 1)).toBe(true);
    expect(shouldSampleVol(0, NaN)).toBe(false);
  });
});
