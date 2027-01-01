// EDGE_STALE_KALSHI_PRICE_AND_WEEKLY_CHECK_2026-12-31 Q2 (site repo): every row that could become a
// published pick is read from Kalshi again before the write; no price, or a worse one → no pick, no alert.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { recheckMint, recheckAlert } from '../src/engine/mint-guard.js';
import { PASS_REASONS } from '../src/engine/commodity-base.js';
import { COMMODITIES } from '../src/engine/commodities.js';
import { __setRulesForTest } from '../src/engine/engine-rules.js';
import { fetchFreshMarkets } from '../src/feeds/kalshi-event.js';

const AT = '2026-12-31T14:48:00.000Z';
const { gold, silver, bitcoin } = COMMODITIES;

// One BUY row as computeSnapshot leaves it. Prices are YES bid/ask; p = model P(YES).
function buyRow({ strike = 3568, side = 'YES', p, bid, ask, tier = 'MODERATE', commodity = 'gold', ...over }) {
  const mid = (bid + ask) / 2;
  const pct = (x) => (x * 100).toFixed(0);
  return {
    snapshot_at: AT, kalshi_quoted_at: AT, commodity, event_ticker: 'EV', event_close_at: '2026-12-31T22:00:00.000Z',
    strike, kalshi_yes: mid, kalshi_yes_bid: bid, kalshi_yes_ask: ask, kalshi_volume_24h: 500, kalshi_open_int: 900,
    options_prob: p, prob_physical: p, calibrated_prob: null, model_version: 'v2_physical',
    edge_pp: p - mid, physical_edge_pp: p - mid, fused_edge_pp: p - mid, net_edge_pp: 0.06,
    direction: `BUY ${side}`, confidence: 'low', fused_confidence: tier, quality_flag: null, pass_reason: null,
    rationale: `Model implies ${pct(p)}% chance ${commodity} above $${strike.toFixed(2)}, market prices it at ${pct(mid)}%. ${side} is underpriced by ${(Math.abs(p - mid) * 100).toFixed(1)}pp. (kept caveat)`,
    max_entry_cents: 66, min_entry_cents: 40, ...over,
  };
}
const snapOf = (rows, over = {}) => ({
  meta: { commodity: rows[0].commodity, topEdge: rows[0], topTier: 'MODERATE', topTierInt: 2, divergenceWarning: false },
  rows, ruleTags: {},
  mintInputs: Object.fromEntries(rows.map((r) => [String(r.strike), { ticker: `T-${r.strike}`, implausibleCeiling: 0.15, lifted: false }])),
  ...over,
});
const market = (bid, ask, over = {}) => ({ yesBid: bid, yesAsk: ask, lastPrice: bid, volume24h: 500, openInterest: 900, ...over });
const reader = (books) => vi.fn(async () => ({
  byTicker: new Map(Object.entries(books).map(([k, m]) => [`T-${k}`, m])), fetchedAtMs: Date.parse(AT) + 1500,
}));
const pickOf = (r) => ({ pick_id: `p-${Math.random()}`, predicted_side: r.direction === 'BUY NO' ? 'NO' : 'YES', market_price_at_pick: r.kalshi_yes, regime_tags: { strike: r.strike } });

let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); __setRulesForTest([], false); });
const failLines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('mint_recheck_failed'));

describe('recheckMint', () => {
  it('the 12-31 gold pick: 65.5¢, then 73¢, model 74.3% → no pick, no alert, one log line with both prices', async () => {
    const row = buyRow({ p: 0.743, bid: 0.65, ask: 0.66 });
    const snap = snapOf([row]);
    const fetchFresh = reader({ 3568: market(0.72, 0.74) });
    expect(await recheckMint(gold, snap, { fetchFresh })).toEqual({ checked: 1, failed: 1 });
    expect(row).toMatchObject({ direction: 'PASS', confidence: 'skip', fused_confidence: 'NO_EDGE', kalshi_yes: 0.73, kalshi_yes_bid: 0.72, kalshi_yes_ask: 0.74 });
    expect(PASS_REASONS).toContain(row.pass_reason);
    expect(row).not.toHaveProperty('max_entry_cents');
    expect(snap.meta).toMatchObject({ topEdge: null, topTier: 'NO_EDGE', topTierInt: 0 });
    expect(failLines()).toHaveLength(1);
    expect(failLines()[0]).toMatch(/\[gold\] mint_recheck_failed \$3568\.00 BUY YES: priced 65\/66c, now 72\/74c/);
    // and no alert can be written from it
    expect(await recheckAlert(gold, snap, { ...pickOf(row), predicted_side: 'YES' }, { fetchFresh })).toBeNull();
    expect(fetchFresh).toHaveBeenCalledTimes(1);
  });

  it('an unchanged price → the pick exactly as today, only the read time moves', async () => {
    const row = buyRow({ p: 0.743, bid: 0.65, ask: 0.66 });
    const before = structuredClone(row);
    const snap = snapOf([row]);
    const fetchFresh = reader({ 3568: market(0.65, 0.66) });
    expect(await recheckMint(gold, snap, { fetchFresh })).toEqual({ checked: 1, failed: 0 });
    expect(row).toEqual({ ...before, kalshi_quoted_at: '2026-12-31T14:48:01.500Z', quote_age_seconds: 0 });
    expect(snap.meta.topEdge).toBe(row);
    expect(failLines()).toHaveLength(0);
    // verified this pass: the alert uses the row without a third read
    expect(await recheckAlert(gold, snap, pickOf(row), { fetchFresh })).toBe(row);
    expect(fetchFresh).toHaveBeenCalledTimes(1);
  });

  it('a failed read → no pick and no alert, the old price kept', async () => {
    const row = buyRow({ p: 0.743, bid: 0.65, ask: 0.66 });
    const snap = snapOf([row]);
    await recheckMint(gold, snap, { fetchFresh: async () => { throw new Error('kalshi 429'); } });
    expect(row).toMatchObject({ direction: 'PASS', fused_confidence: 'NO_EDGE', kalshi_yes: 0.655 });
    expect(failLines()).toHaveLength(1);
    expect(failLines()[0]).toMatch(/priced 65\/66c, now unread \(read failed: kalshi 429\)/);
    expect(await recheckAlert(gold, snap, { ...pickOf(row), predicted_side: 'YES' }, { fetchFresh: async () => { throw new Error('x'); } })).toBeNull();
  });

  it('a market missing from the answer, or with an empty side, is a failed read too', async () => {
    const a = buyRow({ strike: 3568, p: 0.743, bid: 0.65, ask: 0.66 });
    const b = buyRow({ strike: 3573, p: 0.70, bid: 0.60, ask: 0.61 });
    const snap = snapOf([a, b]);
    await recheckMint(gold, snap, { fetchFresh: reader({ 3573: market(0.6, 0) }) });
    expect([a.direction, b.direction]).toEqual(['PASS', 'PASS']);
    expect(failLines()).toHaveLength(2);
  });

  it('a better-than-floor new price is stored as the entry, edges and sentence included', async () => {
    const row = buyRow({ p: 0.743, bid: 0.60, ask: 0.61, tier: 'STRONG' });
    const snap = snapOf([row]);
    await recheckMint(gold, snap, { fetchFresh: reader({ 3568: market(0.63, 0.64) }) });
    expect(row.direction).toBe('BUY YES');
    expect(row).toMatchObject({ kalshi_yes: 0.635, kalshi_yes_bid: 0.63, kalshi_yes_ask: 0.64, fused_confidence: 'MODERATE', max_entry_cents: 66 });
    expect(row.fused_edge_pp).toBeCloseTo(0.108, 10);
    expect(row.edge_pp).toBeCloseTo(0.108, 10);
    expect(row.net_edge_pp).toBeCloseTo(0.743 - 0.64 - 0.02, 10); // same ceil'd fee
    expect(row.rationale).toMatch(/market prices it at 64%\. YES is underpriced by 10\.8pp\. \(kept caveat\)$/);
    expect(snap.mintVerified.has('3568')).toBe(true);
  });

  it('the NO side uses its own 10pp floor at the new bid (silver $43, 12-31)', async () => {
    const row = buyRow({ commodity: 'silver', strike: 43, side: 'NO', p: 0.394, bid: 0.52, ask: 0.54 });
    const snap = snapOf([row]);
    await recheckMint(silver, snap, { fetchFresh: reader({ 43: market(0.34, 0.36) }) });
    expect(row.direction).toBe('PASS');
    const ok = buyRow({ commodity: 'silver', strike: 43, side: 'NO', p: 0.394, bid: 0.54, ask: 0.55 });
    await recheckMint(silver, snapOf([ok]), { fetchFresh: reader({ 43: market(0.52, 0.53) }) });
    expect(ok.direction).toBe('BUY NO');
    expect(ok.net_edge_pp).toBeCloseTo(0.52 - 0.394 - 0.02, 10);
  });

  it('never raises the tier, and a gap over the plausible ceiling is refused', async () => {
    const up = buyRow({ p: 0.743, bid: 0.65, ask: 0.66 });
    await recheckMint(gold, snapOf([up]), { fetchFresh: reader({ 3568: market(0.60, 0.61) }) });
    expect(up).toMatchObject({ direction: 'BUY YES', fused_confidence: 'MODERATE' }); // 13.8pp alone would be STRONG
    const wild = buyRow({ p: 0.743, bid: 0.65, ask: 0.66 });
    await recheckMint(gold, snapOf([wild]), { fetchFresh: reader({ 3568: market(0.50, 0.51) }) });
    expect(wild).toMatchObject({ direction: 'PASS', pass_reason: 'implausible_ceiling' });
  });

  it('a gap that shrinks below the mint tier stays on the board but is not a pick', async () => {
    const row = buyRow({ p: 0.69, bid: 0.60, ask: 0.61 });
    const snap = snapOf([row]);
    // 6pp on a zero-width book clears the 5pp floor only with no fee, so the fee is off here.
    await recheckMint({ ...gold, chargeFees: false }, snap, { fetchFresh: reader({ 3568: market(0.63, 0.63) }) });
    expect(row).toMatchObject({ direction: 'BUY YES', fused_confidence: 'SPECULATIVE' });
    expect(snap.mintVerified.size).toBe(0);
    expect(failLines()[0]).toMatch(/priced 60\/61c, now 63\/63c \(tier is now SPECULATIVE\)/);
  });

  it('a rule-lifted row is held to its rule, not to the net floor it never cleared', async () => {
    __setRulesForTest([{ id: 'lift-1', scope: 'gold-edge', action: 'promote', condition: { edge_pp_min: 7, lift_side_gate: true } }]);
    const lifted = (bid, ask) => {
      const row = buyRow({ p: 0.80, bid: 0.70, ask: 0.72 });
      const snap = snapOf([row], { ruleTags: { 3568: { rules: ['lift-1'] } } });
      snap.mintInputs['3568'].lifted = true;
      return recheckMint(gold, snap, { fetchFresh: reader({ 3568: market(bid, ask) }) }).then(() => row);
    };
    expect((await lifted(0.71, 0.73)).direction).toBe('BUY YES'); // 8pp gross: rule matches
    expect((await lifted(0.73, 0.75)).direction).toBe('PASS'); // 6pp gross: it does not
  });

  it('a suppress rule that matches only at the new price stops the pick', async () => {
    __setRulesForTest([{ id: 'sup-1', scope: 'gold-edge', action: 'suppress', condition: { implied_prob_min: 0.63, implied_prob_max: 0.64 } }]);
    const row = buyRow({ p: 0.743, bid: 0.60, ask: 0.61 });
    await recheckMint(gold, snapOf([row]), { fetchFresh: reader({ 3568: market(0.63, 0.64) }) });
    expect(row).toMatchObject({ direction: 'PASS', pass_reason: 'fused_no_edge' });
  });

  it('reads only what the trigger could mint: no PASS, flagged or SPECULATIVE row, and nothing near expiry', async () => {
    const rows = [
      buyRow({ strike: 1, p: 0.7, bid: 0.6, ask: 0.61, direction: 'PASS' }),
      buyRow({ strike: 2, p: 0.7, bid: 0.6, ask: 0.61, quality_flag: 'kalshi_stale' }),
      buyRow({ strike: 3, p: 0.7, bid: 0.63, ask: 0.64, tier: 'SPECULATIVE' }),
    ];
    const fetchFresh = reader({});
    expect(await recheckMint(gold, snapOf(rows), { fetchFresh })).toEqual({ checked: 0, failed: 0 });
    const near = snapOf([buyRow({ p: 0.743, bid: 0.65, ask: 0.66 })]);
    near.meta.nearExpiry = true;
    await recheckMint(bitcoin, near, { fetchFresh });
    expect(fetchFresh).not.toHaveBeenCalled();
  });

  it('a commodity that alerts on its top edge has every BUY re-read, SPECULATIVE included', async () => {
    const row = buyRow({ p: 0.7, bid: 0.63, ask: 0.64, tier: 'SPECULATIVE' });
    const snap = snapOf([row]);
    await recheckMint({ ...gold, alertOnPickOnly: false }, snap, { fetchFresh: async () => { throw new Error('down'); } });
    expect(snap.meta.topEdge).toBeNull();
  });
});

describe('recheckAlert: a pick minted on an earlier pass whose post failed', () => {
  it('reads the row again; a failed read or a strike that is gone means no alert', async () => {
    const mk = () => buyRow({ p: 0.7, bid: 0.63, ask: 0.64, tier: 'SPECULATIVE' });
    const good = snapOf([mk()]);
    const fetchFresh = reader({ 3568: market(0.63, 0.64) });
    expect(await recheckAlert(gold, good, pickOf(good.rows[0]), { fetchFresh })).toBe(good.rows[0]);
    expect(fetchFresh).toHaveBeenCalledTimes(1);

    const down = snapOf([mk()]);
    expect(await recheckAlert(gold, down, pickOf(down.rows[0]), { fetchFresh: async () => { throw new Error('down'); } })).toBeNull();

    const gone = pickOf(mk());
    expect(await recheckAlert(gold, snapOf([buyRow({ strike: 9, p: 0.7, bid: 0.6, ask: 0.61 })]), gone, { fetchFresh })).toBeNull();
  });

  it('a row now on the other side is never posted under the pick, and is logged once', async () => {
    const row = buyRow({ p: 0.3, bid: 0.45, ask: 0.46, side: 'NO' });
    const snap = snapOf([row]);
    const pick = { ...pickOf(row), predicted_side: 'YES' };
    expect(await recheckAlert(gold, snap, pick)).toBeNull();
    expect(await recheckAlert(gold, snap, pick)).toBeNull();
    expect(failLines()).toHaveLength(1);
  });
});

describe('wiring', () => {
  it('index.js re-reads before the upsert, and the pick alert goes through recheckAlert', () => {
    const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const recheck = src.indexOf('await recheckMint(config, snap)');
    expect(recheck).toBeGreaterThan(src.indexOf('applyOilMintGuard(config, snap)'));
    expect(recheck).toBeLessThan(src.indexOf('await upsertCommodityEdgeRows(snap.rows)'));
    expect(src.indexOf('await recheckAlert(config, snap, pick)')).toBeLessThan(src.indexOf('postCommodityAlert(metaForPick)'));
  });

  it('the re-read is one fresh REST call naming the tickers, with a per-second URL (no CDN copy)', async () => {
    const urls = [];
    const orig = globalThis.fetch;
    globalThis.fetch = async (u) => { urls.push(String(u)); return { ok: true, json: async () => ({ markets: [{ ticker: 'A', yes_bid_dollars: '0.72', yes_ask_dollars: '0.73', volume_24h_fp: '9.00' }] }) }; };
    try {
      const r = await fetchFreshMarkets(['A', 'B']);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(/\/markets\?tickers=A,B&min_close_ts=\d{10}&limit=1000$/);
      expect(r.byTicker.get('A')).toMatchObject({ yesBid: 0.72, yesAsk: 0.73, volume24h: 9 });
      expect(r.byTicker.has('B')).toBe(false);
    } finally { globalThis.fetch = orig; }
  });
});
