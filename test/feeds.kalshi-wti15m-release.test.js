// A3 of prediction-marketspicks handoffs/OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09.md — the release-hour
// KXWTI15M book recorder's planning and sampling math.
import { describe, it, expect } from 'vitest';
import { planForDay, wti15mTicker, dueForSample, sampleRow } from '../src/feeds/kalshi-wti15m-release.js';
import { emptyBook, applySnapshot } from '../src/feeds/kalshi-btc15m.js';

const R_DEC02 = Date.parse('2026-12-02T10:30:00-05:00'); // Wed 10:30 ET
const R_NOV12 = Date.parse('2026-11-12T12:00:00-05:00'); // Veterans Day week: Thu 12:00 ET

describe('wti15mTicker', () => {
  it('names the market by the ET close (checked against settled markets)', () => {
    expect(wti15mTicker(Date.parse('2026-12-02T10:45:00-05:00')).market).toBe('KXWTI15M-26DEC021045-45');
    expect(wti15mTicker(Date.parse('2026-08-12T10:45:00-04:00')).market).toBe('KXWTI15M-26AUG121045-45');
    expect(wti15mTicker(Date.parse('2026-12-09T09:00:00-05:00')).event).toBe('KXWTI15M-26DEC090900');
  });
});

describe('planForDay', () => {
  it('a release day captures R−15 … R+45, not control', () => {
    const plan = planForDay(Date.parse('2026-12-02T08:00:00-05:00'), [R_DEC02]);
    expect(plan.map((w) => w.offsetMin)).toEqual([-15, 0, 15, 30, 45]);
    expect(plan.every((w) => !w.isControl)).toBe(true);
    expect(plan[1].market).toBe('KXWTI15M-26DEC021045-45'); // window opening at R closes 10:45
    expect(plan[0].releaseAt).toBe(new Date(R_DEC02).toISOString());
  });
  it("another weekday of the week captures the release's clock as control", () => {
    const plan = planForDay(Date.parse('2026-11-30T08:00:00-05:00'), [R_DEC02]); // Monday
    expect(plan.every((w) => w.isControl)).toBe(true);
    expect(plan[1].market).toBe('KXWTI15M-26NOV301045-45');
    expect(plan[1].releaseAt).toBe(new Date(Date.parse('2026-11-30T10:30:00-05:00')).toISOString());
  });
  it('a holiday week anchors controls on the Thursday-noon release', () => {
    const plan = planForDay(Date.parse('2026-11-10T08:00:00-05:00'), [R_NOV12]); // Tuesday
    expect(plan[1].market).toBe('KXWTI15M-26NOV101215-15');
  });
  it('weekends and weeks with no release capture nothing', () => {
    expect(planForDay(Date.parse('2026-12-05T08:00:00-05:00'), [R_DEC02])).toEqual([]);
    expect(planForDay(Date.parse('2026-12-14T08:00:00-05:00'), [R_DEC02])).toEqual([]);
  });
});

describe('sampling', () => {
  it('samples every second for the first minute, every 5 s after', () => {
    const open = 1_000_000;
    expect(dueForSample(open, null, open + 100)).toBe(true);
    expect(dueForSample(open, open + 1_000, open + 1_500)).toBe(false);
    expect(dueForSample(open, open + 1_000, open + 2_000)).toBe(true);
    expect(dueForSample(open, open + 61_000, open + 63_000)).toBe(false);
    expect(dueForSample(open, open + 61_000, open + 66_000)).toBe(true);
  });
  it('stores the top of book in cents with sizes; YES ask = 1 − best NO bid', () => {
    const b = emptyBook();
    applySnapshot(b, { yes_dollars_fp: [['0.42', '120']], no_dollars_fp: [['0.55', '80']] });
    const w = { event: 'KXWTI15M-26DEC021045', closeMs: Date.parse('2026-12-02T15:45:00Z'), isControl: false, releaseAt: 'x', offsetMin: 0 };
    const r = sampleRow(w, b, Date.parse('2026-12-02T15:30:05Z'));
    expect([r.yes_bid_c, r.yes_ask_c, r.yes_bid_qty, r.yes_ask_qty, r.tau_s]).toEqual([42, 45, 120, 80, 895]);
  });
});
