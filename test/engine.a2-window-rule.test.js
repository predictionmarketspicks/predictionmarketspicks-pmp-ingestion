// BTC committee A2 (site BTC_BOT_COMMITTEE_PIPELINE_AND_LAB_2026-12-18): PLAY only 5–30 min before close.
// minutes_to_close_min predicate, cap_tier downgrades, and the rule-downgrade shadow rows.
import { describe, it, expect } from 'vitest';
import { conditionMatches, applyEngineRules, ruleContext, downgradedTier } from '../src/engine/engine-rules.js';
import { downgradeFusedTier } from '../src/engine/thresholds.js';
import { selectRuleDowngradeShadow } from '../src/engine/commodity-base.js';

const A2 = { id: 'a2a2a2a2-0000', scope: 'bitcoin-edge', action: 'downgrade', condition: { minutes_to_close_min: 30, cap_tier: 'SPECULATIVE' }, status: 'active' };
const FLOOR12 = { id: 'f12f12f1-0000', scope: 'bitcoin-edge', action: 'downgrade', condition: { edge_pp_max: 11.999, cap_tier: 'SPECULATIVE' }, status: 'active' };
const NOW = new Date('2026-12-18T15:00:00Z');
const ctx = (min, edge = 0.15) => ruleContext({ commodity: 'bitcoin', now: NOW, direction: 'BUY YES', kalshiYes: 0.6, chosenEdge: edge, fusedTier: 'STRONG', minutesToClose: min });

describe('minutes_to_close_min', () => {
  it('matches at or past the threshold, not inside it', () => {
    expect(conditionMatches(A2.condition, ctx(45))).toBe(true);
    expect(conditionMatches(A2.condition, ctx(30))).toBe(true);
    expect(conditionMatches(A2.condition, ctx(20))).toBe(false);
  });
  it('fails toward publishing when the ctx has no close time', () => {
    expect(conditionMatches(A2.condition, ctx(null))).toBe(false);
  });
});

describe('cap_tier', () => {
  it('a STRONG row under a capped downgrade drops to SPECULATIVE (never a PLAY), not one notch', () => {
    const v = applyEngineRules(ctx(45), { enabled: true, rules: [A2] });
    expect(v.downgrade).toBe(true);
    expect(v.capTier).toBe('SPECULATIVE');
    expect(downgradedTier('STRONG', v.capTier, downgradeFusedTier)).toBe('SPECULATIVE');
    expect(downgradedTier('MODERATE', v.capTier, downgradeFusedTier)).toBe('SPECULATIVE');
  });
  it('a plain downgrade (no cap) is still one notch — the 12-07 under-55¢ rule is unchanged', () => {
    expect(downgradedTier('STRONG', null, downgradeFusedTier)).toBe('MODERATE');
  });
  it('inside the window and over 12pp: no rule matches, the row stays a PLAY', () => {
    const v = applyEngineRules(ctx(20, 0.15), { enabled: true, rules: [A2, FLOOR12] });
    expect(v.matched).toHaveLength(0);
  });
  it('the 12-point floor catches an 11pp row inside the window', () => {
    const v = applyEngineRules(ctx(20, 0.11), { enabled: true, rules: [A2, FLOOR12] });
    expect(v.downgrade).toBe(true);
    expect(v.capTier).toBe('SPECULATIVE');
  });
});

describe('selectRuleDowngradeShadow', () => {
  const row = (over = {}) => ({
    strike: 101000, snapshot_at: '2026-12-18T15:00:00.000Z', event_close_at: '2026-12-18T16:00:00.000Z',
    commodity: 'bitcoin', event_ticker: 'KXBTCD-26DEC1811', kalshi_yes: 0.6, options_prob: 0.75, quality_flag: null,
    entry_floor: null, fused_edge_pp: 0.15, model_version: 'v1', ...over,
  });
  const cand = (over = {}) => ({ strike: 101000, direction: 'BUY YES', tier: 'STRONG', minutesToClose: 60, ruleIds: [A2.id], ...over });
  it('writes a graded off-record row for a pick the rule took out of the mint', () => {
    const out = selectRuleDowngradeShadow([cand()], [row()], { commodity: 'bitcoin' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ tool_slug: 'bitcoin-edge', reason: 'rule_downgrade', predicted_side: 'YES', cost: 0.6, confidence: 'watch' });
    expect(out[0].event_day_key).toBe('bitcoin:KXBTCD-26DEC1811:2026-12-18:rule_downgrade');
    expect(out[0].regime_tags.minutes_to_close).toBe(60);
  });
  it('skips rows the mint would never have taken (flagged, under the 40¢ floor, past the horizon)', () => {
    expect(selectRuleDowngradeShadow([cand()], [row({ quality_flag: 'kalshi_stale' })], { commodity: 'bitcoin' })).toHaveLength(0);
    expect(selectRuleDowngradeShadow([cand()], [row({ kalshi_yes: 0.3 })], { commodity: 'bitcoin' })).toHaveLength(0);
    expect(selectRuleDowngradeShadow([cand()], [row({ event_close_at: '2026-12-20T16:00:00.000Z' })], { commodity: 'bitcoin' })).toHaveLength(0);
  });
  it('a NO pick is costed on the NO side', () => {
    const out = selectRuleDowngradeShadow([cand({ direction: 'BUY NO' })], [row({ kalshi_yes: 0.4 })], { commodity: 'bitcoin' });
    expect(out[0]).toMatchObject({ predicted_side: 'NO', cost: 0.6 });
  });
});
