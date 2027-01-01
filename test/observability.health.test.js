// Liveness gate — pure-function tests (no HTTP, no feeds).
// BetterStack pages on the 503 produced by evaluateLiveness, so the threshold
// + grace logic must stay deterministic and the public surface stable.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let health;

const ET_MARKET_NOON = new Date('2026-05-13T16:00:00Z'); // Wed 12:00 ET (DST)
const ET_OFF_HOURS_LATE = new Date('2026-05-14T06:00:00Z'); // Thu 02:00 ET
const ET_WEEKEND = new Date('2026-05-09T16:00:00Z'); // Sat 12:00 ET

beforeEach(async () => {
  // Pin module load to a fixed instant a few days before the test fixtures so
  // the module-scoped startedAt is stable AND in the past relative to the
  // Wed/Thu/Sat timestamps below. Without this, once real wall-clock crosses
  // the fixture dates, every evaluateLiveness call falls into the boot-grace
  // branch and the threshold tests silently pass-by-default.
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-08T00:00:00Z'));
  vi.resetModules();
  health = await import('../src/observability/health.js');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isUsMarketOpen', () => {
  it('treats a weekday noon ET instant as market hours', () => {
    expect(health.isUsMarketOpen(ET_MARKET_NOON)).toBe(true);
  });

  it('treats overnight as off-hours', () => {
    expect(health.isUsMarketOpen(ET_OFF_HOURS_LATE)).toBe(false);
  });

  it('treats Saturday as off-hours', () => {
    expect(health.isUsMarketOpen(ET_WEEKEND)).toBe(false);
  });
});

describe('evaluateLiveness', () => {
  it('returns healthy=true during the 60s boot grace, even with no ticks', () => {
    health.markFeedRequired('kalshi');
    const result = health.evaluateLiveness(Date.now() + 1000);
    expect(result.healthy).toBe(true);
    expect(result.grace).toBe(true);
    expect(result.stale).toEqual([]);
  });

  it('flags never_ticked feeds as stale once boot grace elapses', () => {
    health.markFeedRequired('kalshi');
    const after = Date.now() + 61_000;
    const result = health.evaluateLiveness(after);
    expect(result.healthy).toBe(false);
    expect(result.stale).toEqual([{ name: 'kalshi', reason: 'never_ticked' }]);
  });

  it('uses 90s threshold during US market hours', () => {
    // Force a market-hours instant via a function override would be cleaner,
    // but evaluateLiveness derives "in market hours" from `new Date(nowMs)`.
    // We pick a Wednesday 12:00 ET timestamp that's also >60s past startedAt.
    health.markFeedRequired('kalshi');
    const marketNoonMs = ET_MARKET_NOON.getTime();
    health.recordTick.call(null, 'kalshi'); // flips lastTickAt to NOW
    // We then ask: at marketNoonMs (a fixed wall-clock), how stale is the tick?
    // For the test we mutate state manually so we don't depend on real time.
    health.setFeedStatus('kalshi', { lastTickAt: marketNoonMs - 80_000 });
    const fresh = health.evaluateLiveness(marketNoonMs);
    expect(fresh.healthy).toBe(true);
    expect(fresh.thresholdMs).toBe(90_000);
    expect(fresh.inMarketHours).toBe(true);

    health.setFeedStatus('kalshi', { lastTickAt: marketNoonMs - 95_000 });
    const stale = health.evaluateLiveness(marketNoonMs);
    expect(stale.healthy).toBe(false);
    expect(stale.stale[0]).toMatchObject({ name: 'kalshi', reason: 'stale' });
  });

  it('uses 300s threshold off-hours', () => {
    health.markFeedRequired('kalshi');
    const offMs = ET_OFF_HOURS_LATE.getTime();
    health.setFeedStatus('kalshi', { lastTickAt: offMs - 250_000 });
    const fresh = health.evaluateLiveness(offMs);
    expect(fresh.healthy).toBe(true);
    expect(fresh.thresholdMs).toBe(300_000);
    expect(fresh.inMarketHours).toBe(false);

    health.setFeedStatus('kalshi', { lastTickAt: offMs - 320_000 });
    const stale = health.evaluateLiveness(offMs);
    expect(stale.healthy).toBe(false);
  });

  it('only gates on required feeds — non-required ones cannot fail readiness', () => {
    health.registerFeed('decorative_only');
    const after = Date.now() + 120_000;
    const result = health.evaluateLiveness(after);
    expect(result.healthy).toBe(true);
    expect(result.stale).toEqual([]);
  });

  it('reports each required feed independently', () => {
    health.markFeedRequired('kalshi');
    health.markFeedRequired('polymarket');
    const t = ET_MARKET_NOON.getTime();
    health.setFeedStatus('kalshi', { lastTickAt: t - 30_000 });
    health.setFeedStatus('polymarket', { lastTickAt: t - 200_000 });
    const result = health.evaluateLiveness(t);
    expect(result.healthy).toBe(false);
    expect(result.stale.map((s) => s.name)).toEqual(['polymarket']);
  });

  it('drops requiredOffHours:false feeds from the gate when off-hours but keeps them during market hours', () => {
    // Databento feeds: OPRA dark off-hours, engine deliberately pauses writes,
    // so the feed is intentionally idle overnight and shouldn't 503 /health.
    health.markFeedRequired('databento_slv', {
      maxStaleMs: 60 * 1000,
      requiredOffHours: false,
    });

    // Off-hours: arbitrarily stale (or never ticked) is fine — the feed is
    // dropped from the gate entirely.
    const offMs = ET_OFF_HOURS_LATE.getTime();
    health.setFeedStatus('databento_slv', { lastTickAt: offMs - 30 * 60 * 1000 });
    expect(health.evaluateLiveness(offMs).healthy).toBe(true);
    // Even if it never ticked at all, off-hours readiness still passes.
    health.setFeedStatus('databento_slv', { lastTickAt: null });
    expect(health.evaluateLiveness(offMs).healthy).toBe(true);

    // Market hours: the 60s maxStaleMs applies, never_ticked fails, 95s fails.
    const marketMs = ET_MARKET_NOON.getTime();
    health.setFeedStatus('databento_slv', { lastTickAt: null });
    expect(health.evaluateLiveness(marketMs).healthy).toBe(false);
    health.setFeedStatus('databento_slv', { lastTickAt: marketMs - 95_000 });
    const marketStale = health.evaluateLiveness(marketMs);
    expect(marketStale.healthy).toBe(false);
    expect(marketStale.stale[0]).toMatchObject({
      name: 'databento_slv',
      thresholdMs: 60 * 1000,
    });
  });

  it('honors per-feed maxStaleMs override beyond the global threshold', () => {
    // Massive on delayed tier polls every 15min; would false-page on the
    // 90s market-hours threshold without an override.
    health.markFeedRequired('massive_slv', { maxStaleMs: 17 * 60 * 1000 });
    const t = ET_MARKET_NOON.getTime();

    // 10min stale — well past the 90s default but under the 17min override
    health.setFeedStatus('massive_slv', { lastTickAt: t - 10 * 60 * 1000 });
    const fresh = health.evaluateLiveness(t);
    expect(fresh.healthy).toBe(true);
    expect(fresh.stale).toEqual([]);

    // 18min stale — past the 17min override
    health.setFeedStatus('massive_slv', { lastTickAt: t - 18 * 60 * 1000 });
    const stale = health.evaluateLiveness(t);
    expect(stale.healthy).toBe(false);
    expect(stale.stale[0]).toMatchObject({
      name: 'massive_slv',
      reason: 'stale',
      thresholdMs: 17 * 60 * 1000,
    });
  });
});

describe('offHoursMaxStaleMs', () => {
  it('widens the gate off-hours only, and still catches a feed that died overnight', () => {
    health.markFeedRequired('yahoo_cl_f_spot', { maxStaleMs: 17 * 60 * 1000, offHoursMaxStaleMs: 62 * 60 * 1000 });
    const off = ET_OFF_HOURS_LATE.getTime();
    health.setFeedStatus('yahoo_cl_f_spot', { lastTickAt: off - 45 * 60 * 1000 });
    expect(health.evaluateLiveness(off).healthy).toBe(true);
    health.setFeedStatus('yahoo_cl_f_spot', { lastTickAt: off - 63 * 60 * 1000 });
    expect(health.evaluateLiveness(off).stale[0]).toMatchObject({ name: 'yahoo_cl_f_spot', thresholdMs: 62 * 60 * 1000 });
    const mkt = ET_MARKET_NOON.getTime();
    health.setFeedStatus('yahoo_cl_f_spot', { lastTickAt: mkt - 20 * 60 * 1000 });
    expect(health.evaluateLiveness(mkt).stale[0]).toMatchObject({ thresholdMs: 17 * 60 * 1000 });
  });
});

describe('snapshot', () => {
  it('marks required feeds with required=true', () => {
    health.markFeedRequired('kalshi');
    health.registerFeed('arb_engine');
    const snap = health.snapshot();
    expect(snap.feeds.kalshi.required).toBe(true);
    expect(snap.feeds.arb_engine.required).toBe(false);
  });
});

// P0-B (ENGINE_OUTAGE_ALARMS_AND_OPEN_FIXES_2026-11-03): "no input arrived" must
// alarm in market hours after the grace; a closed market never alarms.
describe('missingInputAlarmDue', () => {
  const since = Date.parse('2026-11-02T15:00:00Z');
  it('stays quiet inside the 10-min grace', () => {
    expect(health.missingInputAlarmDue({ sinceMs: since, nowMs: since + health.MISSING_INPUT_GRACE_MS - 1, marketOpen: true })).toBe(false);
  });
  it('fires at the grace boundary while the market is open', () => {
    expect(health.missingInputAlarmDue({ sinceMs: since, nowMs: since + health.MISSING_INPUT_GRACE_MS, marketOpen: true })).toBe(true);
  });
  it('never fires while the market is closed (a weekend with no chain is not an outage)', () => {
    expect(health.missingInputAlarmDue({ sinceMs: since, nowMs: since + 49 * 3600_000, marketOpen: false })).toBe(false);
  });
  it('never fires without a start time', () => {
    expect(health.missingInputAlarmDue({ sinceMs: null, nowMs: since, marketOpen: true })).toBe(false);
  });
});

// N5 (MCP_DEEP_DIVE_AND_GROWTH_FIXES_2026-11-04): no open event alarms like a missing input.
describe('noEventAlarmDue', () => {
  const start = Date.parse('2026-11-02T15:00:00Z');
  const grace = () => health.MISSING_INPUT_GRACE_MS;
  it('starts its clock on the first pass and stays quiet through the roll gap', () => {
    const state = {};
    expect(health.noEventAlarmDue(state, { nowMs: start, marketOpen: true })).toBe(false);
    expect(state.noEventSince).toBe(start);
    expect(health.noEventAlarmDue(state, { nowMs: start + grace() - 1, marketOpen: true })).toBe(false);
  });
  it('fires at the grace boundary in market hours', () => {
    const state = {};
    health.noEventAlarmDue(state, { nowMs: start, marketOpen: true });
    expect(health.noEventAlarmDue(state, { nowMs: start + grace(), marketOpen: true })).toBe(true);
  });
  it('stays quiet off-hours, however long the gap', () => {
    const state = {};
    expect(health.noEventAlarmDue(state, { nowMs: start, marketOpen: false })).toBe(false);
    expect(health.noEventAlarmDue(state, { nowMs: start + 49 * 3600_000, marketOpen: false })).toBe(false);
    expect(state.noEventSince).toBeNull();
  });
  it('gives the full grace at the open after a closed market', () => {
    const state = { noEventSince: start };
    health.noEventAlarmDue(state, { nowMs: start + 60_000, marketOpen: false });
    const open = start + 65 * 3600_000;
    expect(health.noEventAlarmDue(state, { nowMs: open, marketOpen: true })).toBe(false);
    expect(health.noEventAlarmDue(state, { nowMs: open + grace(), marketOpen: true })).toBe(true);
  });
});

// EDGE_STALE_KALSHI_PRICE_AND_WEEKLY_CHECK_2026-12-31 Q3: gold wrote nothing for 75 minutes on 12-31
// while /health said healthy. A watched engine that writes no snapshot is stale, and says why.
describe('an engine that writes no snapshot', () => {
  const et = (iso) => Date.parse(`${iso}-05:00`);
  const MIN = 60_000;
  const darkNames = (ms) => health.evaluateLiveness(ms).stale;

  it('gold, 16 min without a snapshot at 1:16 PM ET → stale with no_options_chain, and not healthy', () => {
    health.watchSnapshots('gold');
    health.recordSnapshotWrite('gold', et('2026-12-31T13:00:00'));
    health.recordSnapshotSkip('gold', 'no_options_chain');
    const r = health.evaluateLiveness(et('2026-12-31T13:16:00'));
    expect(r.healthy).toBe(false);
    expect(r.stale).toEqual([{ name: 'gold_engine', reason: 'no_options_chain', ageMs: 16 * MIN, thresholdMs: health.ENGINE_DARK_MS }]);
    // control: 15 min exactly is not dark yet
    expect(darkNames(et('2026-12-31T13:15:00'))).toEqual([]);
  });

  it('oil: dark before 2:30 PM ET counts, 3 PM does not', () => {
    health.watchSnapshots('oil');
    health.recordSnapshotWrite('oil', et('2026-12-31T14:00:00'));
    expect(darkNames(et('2026-12-31T14:29:00'))).toHaveLength(1);
    expect(darkNames(et('2026-12-31T14:30:00'))).toEqual([]);
    expect(darkNames(et('2026-12-31T15:00:00'))).toEqual([]);
  });

  it('a holiday, a weekend, overnight and the hours after an early close never count', () => {
    for (const c of ['gold', 'silver', 'oil']) health.watchSnapshots(c);
    for (const t of ['2027-01-01T12:00:00', '2027-01-02T12:00:00', '2027-01-03T12:00:00', '2027-01-04T03:00:00', '2027-01-04T16:00:00', '2026-12-24T13:30:00']) {
      expect(darkNames(et(t)), t).toEqual([]);
    }
  });

  it('the long weekend is not silence: Monday counts from the open, with room for the first snapshot', () => {
    health.watchSnapshots('silver');
    health.recordSnapshotWrite('silver', et('2026-12-31T15:58:00'));
    expect(darkNames(et('2027-01-04T09:30:00'))).toEqual([]);
    expect(darkNames(et('2027-01-04T09:50:00'))).toEqual([]);
    expect(darkNames(et('2027-01-04T09:51:00'))).toMatchObject([{ name: 'silver_engine', reason: 'no_snapshot' }]);
  });

  it('an engine nobody watches is never listed (bitcoin, copper)', () => {
    health.recordSnapshotWrite('bitcoin', et('2026-12-31T10:00:00'));
    health.recordSnapshotSkip('bitcoin', 'no_spot_price');
    expect(darkNames(et('2026-12-31T13:00:00'))).toEqual([]);
  });

  it('#bot-logs: one message when dark, silence while it lasts, one on recovery', () => {
    health.watchSnapshots('gold');
    health.recordSnapshotWrite('gold', et('2026-12-31T13:00:00'));
    health.recordSnapshotSkip('gold', 'no_options_chain');
    const check = health.createEngineDarkAlarm();
    const said = [];
    for (let m = 0; m <= 75; m++) said.push(...check(et('2026-12-31T13:00:00') + m * MIN));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/gold engine dark.*16 min.*no_options_chain/);
    health.recordSnapshotWrite('gold', et('2026-12-31T14:15:30'));
    expect(check(et('2026-12-31T14:16:00'))).toEqual([expect.stringMatching(/gold engine recovered/)]);
    expect(check(et('2026-12-31T14:17:00'))).toEqual([]);
  });

  it('#bot-logs: oil dark at 2:30 PM goes quiet, with no false recovery', () => {
    health.watchSnapshots('oil');
    health.recordSnapshotWrite('oil', et('2026-12-31T14:00:00'));
    const check = health.createEngineDarkAlarm();
    expect(check(et('2026-12-31T14:20:00'))).toHaveLength(1);
    expect(check(et('2026-12-31T14:30:00'))).toEqual([]);
    expect(check(et('2026-12-31T15:30:00'))).toEqual([]);
  });
});
