// Site BTC_TOOLS_AUDIT_AND_KALSHI_5MIN_2026-12-31 U4: chain age on /health and the 15-minute alarm.
import { describe, it, expect } from 'vitest';
import { chainHealth, createChainLateAlarm } from '../src/engine/liq-odds-service.js';

const T0 = Date.parse('2026-12-31T15:00:00Z');
const atm = { contractType: 'call', strike: 100, expirationDate: '2027-01-08', iv: 0.2, bid: 1, ask: 1.05 };
const chain = (ageMs, now = T0) => ({ fetchedAt: now - 1_000, newestQuoteAt: now - ageMs, spot: 100, contracts: [atm, { ...atm, contractType: 'put' }] });
const MIN = 60_000;

describe('chain health', () => {
  it('names the age and the reason, and carries no price', () => {
    const h = chainHealth(['GLD', 'IBIT', 'SLV'], (p) => ({ GLD: chain(5_000), IBIT: chain(90_000) })[p] ?? null, T0);
    expect(h).toEqual({
      GLD: { quoteAgeMs: 5_000, fetchedAgeMs: 1_000, staleReason: null },
      IBIT: { quoteAgeMs: 90_000, fetchedAgeMs: 1_000, staleReason: 'chain_age' },
      SLV: { quoteAgeMs: null, fetchedAgeMs: null, staleReason: 'no_chain' },
    });
  });

  it('alarms once after 15 minutes late in session, then once on recovery', () => {
    const check = createChainLateAlarm();
    const late = { GLD: { quoteAgeMs: 90_000 }, IBIT: { quoteAgeMs: 2_000 } };
    const msgs = [];
    for (let m = 0; m <= 40; m++) msgs.push(check(late, T0 + m * MIN, true));
    expect(msgs.findIndex(Boolean)).toBe(15);
    expect(msgs.filter(Boolean)).toHaveLength(1);
    expect(msgs[15]).toMatch(/GLD \(late 15 min, newest quote 90s old\)/);
    expect(msgs[15]).not.toMatch(/IBIT/);
    expect(check({ GLD: { quoteAgeMs: 1_000 }, IBIT: { quoteAgeMs: 1_000 } }, T0 + 41 * MIN, true)).toMatch(/recovered/);
  });

  it('a dip back under 60 s restarts the clock; closed hours never alarm', () => {
    const check = createChainLateAlarm();
    const late = { GLD: { quoteAgeMs: null } };
    for (let m = 0; m < 14; m++) expect(check(late, T0 + m * MIN, true)).toBeNull();
    expect(check({ GLD: { quoteAgeMs: 3_000 } }, T0 + 14 * MIN, true)).toBeNull();
    for (let m = 15; m < 29; m++) expect(check(late, T0 + m * MIN, true)).toBeNull();
    const night = createChainLateAlarm();
    for (let m = 0; m < 60; m++) expect(night(late, T0 + m * MIN, false)).toBeNull();
  });
});
