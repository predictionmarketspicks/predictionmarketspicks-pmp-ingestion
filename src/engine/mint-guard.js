// Two guards on what may become a published pick. recheckMint (all commodities) is at the
// bottom of this file; the first one is the mint-timing guard for the daily oil engine (site repo
// handoffs/OIL_EDGE_DEEP_DIVE_2026-11-09.md §4 U3).
//
// The mint is a DB trigger on commodity_edge_signals
// (_leaderboard_commodity_pick_insert): it mints a tool_picks row from the FIRST
// BUY row it sees per (commodity, event, ET day) with a MODERATE+ fused tier and
// no quality flag. The engine therefore controls WHEN a mint can happen only by
// what it upserts — a BUY row written at 9:36 ET is a pick, full stop.
//
// Two gates, oil only:
//   1. No oil BUY before 10:00 ET. The 9:36 tick is the worst-informed minute of
//      the session: the first Yahoo print of the day is the pre-open, the USO
//      chain has just opened, and the measured record splits 9 AM mints −$6.28
//      over 219 picks vs 10 AM +$8.06 over 39 (§3; batch-day caveat noted there).
//   2. No oil BUY when the spot is older than 60 s. With the U1 delta-bridge the
//      spot is as-of the proxy's last print, so > 60 s means the bridge fell back
//      to the raw delayed quote. Belt behind U1's 120 s tier demotion.
//
// A guarded row becomes PASS / skip / NO_EDGE with pass_reason 'fused_no_edge'
// (the vocabulary is a DB CHECK — "cleared every gate, then a cap collapsed it"
// is exactly this case) and the reason appended to its rationale. entry_floor
// WATCH rows are left alone: they are off-record by construction. Pure; no I/O.

import { etClock } from './engine-rules.js';
import { repriceBuyRow, failMint, topOf } from './commodity-base.js';
import { fetchFreshMarkets } from '../feeds/kalshi-event.js';
import { findPickRow } from '../delivery/alert-key.js';

export const OIL_MINT_OPEN_HOUR_ET = 10;
export const OIL_MINT_MAX_SPOT_AGE_MS = 60_000;

/**
 * Decide whether the oil mint is open right now. Returns null when it is, or a
 * short reason string when it is not. `meta` is snap.meta (spotPublishTimeMs).
 */
export function oilMintBlockReason(meta, { nowMs = Date.now(), openHourEt = OIL_MINT_OPEN_HOUR_ET, maxSpotAgeMs = OIL_MINT_MAX_SPOT_AGE_MS } = {}) {
  const { hourEt } = etClock(new Date(nowMs));
  if (hourEt < openHourEt) return `before ${String(openHourEt).padStart(2, '0')}:00 ET (${hourEt}h)`;
  const published = meta?.spotPublishTimeMs;
  if (!Number.isFinite(published)) return 'spot age unknown';
  const ageMs = nowMs - published;
  if (ageMs > maxSpotAgeMs) return `spot ${Math.round(ageMs / 1000)}s old (max ${maxSpotAgeMs / 1000}s)`;
  return null;
}

/**
 * Apply the guard to a snapshot IN PLACE. Oil only — every other commodity is
 * returned untouched. Returns { blocked: reason | null, demoted: n }.
 */
export function applyOilMintGuard(config, snap, opts = {}) {
  if (!snap || config?.commodity !== 'oil') return { blocked: null, demoted: 0 };
  const reason = oilMintBlockReason(snap.meta, opts);
  if (!reason) return { blocked: null, demoted: 0 };
  let demoted = 0;
  for (const r of snap.rows ?? []) {
    if (r.direction !== 'BUY YES' && r.direction !== 'BUY NO') continue;
    r.direction = 'PASS';
    r.confidence = 'skip';
    r.fused_confidence = 'NO_EDGE';
    r.pass_reason = 'fused_no_edge';
    r.rationale = `${r.rationale ?? ''} (mint guard: ${reason} — no oil pick is minted here)`.trim();
    demoted += 1;
  }
  if (snap.meta) {
    snap.meta.topEdge = null;
    snap.meta.topTier = 'NO_EDGE';
    snap.meta.mintGuard = reason;
  }
  return { blocked: reason, demoted };
}

// ── Look again before publishing (site repo EDGE_STALE_KALSHI_PRICE_AND_WEEKLY_CHECK_2026-12-31 Q2) ──
//
// A pick is a claim that a price was there. Between the book pull and the write the price can
// move, and a wrong book mints first because the mint fires on big gaps. So every row the DB
// trigger could turn into a pick is read from Kalshi once more (REST, never the socket) and
// re-priced with the same model probability, fee and floors. What no longer clears is written
// as PASS, which is the only way to say "no pick" to a trigger.

const isBuy = (r) => r.direction === 'BUY YES' || r.direction === 'BUY NO';
const isMintTier = (r) => r.fused_confidence === 'MODERATE' || r.fused_confidence === 'STRONG';
const book = (bid, ask) => `${bid == null ? '-' : Math.round(bid * 1000) / 10}/${ask == null ? '-' : Math.round(ask * 1000) / 10}c`;

function logFailure(config, { strike, side, before, after, reason }) {
  console.warn(
    `[${config.commodity}] mint_recheck_failed $${Number(strike).toFixed(2)} ${side}: priced ${before}, now ${after} (${reason})`,
  );
}

/**
 * Read `rows` again and re-price them in place. Returns the strikes that still stand as a play.
 * A failed read, or a market Kalshi does not return, fails every row it covers. `mintOnly`: a
 * row still a play but under the mint's own tier does not count (it stays on the board as is).
 */
async function rereadRows(config, snap, rows, { fetchFresh, mintOnly }) {
  const passed = new Set();
  const inputsOf = (r) => snap.mintInputs?.[String(r.strike)] ?? {};
  let read = null;
  let readError = null;
  try {
    read = await fetchFresh(rows.map((r) => inputsOf(r).ticker).filter(Boolean));
  } catch (err) {
    readError = `read failed: ${err?.message || err}`;
  }
  for (const r of rows) {
    const inputs = inputsOf(r);
    const side = r.direction;
    const before = book(r.kalshi_yes_bid, r.kalshi_yes_ask);
    const fresh = read?.byTicker.get(inputs.ticker) ?? null;
    let reason;
    if (fresh) {
      reason = repriceBuyRow(r, fresh, read.fetchedAtMs, config, {
        inputs,
        ruleIds: snap.ruleTags?.[String(r.strike)]?.rules ?? [],
        afterHours: snap.meta?.afterHours === true,
      });
    } else {
      reason = failMint(r, readError ?? 'Kalshi did not return this market');
      r.rationale = 'Not a play: Kalshi could not be read again before publishing.';
    }
    if (reason == null && mintOnly && !isMintTier(r)) reason = `tier is now ${r.fused_confidence}`;
    if (reason == null) passed.add(String(r.strike));
    else logFailure(config, { strike: r.strike, side, before, after: fresh ? book(fresh.yesBid, fresh.yesAsk) : 'unread', reason });
  }
  return passed;
}

/**
 * Re-read every row this snapshot could publish as a pick, in place, BEFORE the upsert.
 * Mintable = a BUY with no quality flag at MODERATE or better (the DB trigger's own test). A
 * commodity that alerts on its top edge instead of its pick has every BUY re-read.
 * Marks the survivors in snap.mintVerified; recomputes meta.topEdge / topTier.
 */
export async function recheckMint(config, snap, { fetchFresh = fetchFreshMarkets } = {}) {
  snap.mintVerified = new Set();
  if (snap.meta?.nearExpiry) return { checked: 0, failed: 0 }; // nothing is upserted in this window
  const rows = (snap.rows ?? []).filter(
    (r) => isBuy(r) && r.quality_flag == null && (isMintTier(r) || config.alertOnPickOnly !== true),
  );
  if (rows.length === 0) return { checked: 0, failed: 0 };
  const passed = await rereadRows(config, snap, rows, { fetchFresh, mintOnly: config.alertOnPickOnly === true });
  snap.mintVerified = passed;
  if (snap.meta) Object.assign(snap.meta, topOf(snap.rows, snap.meta.divergenceWarning === true));
  return { checked: rows.length, failed: rows.length - passed.size };
}

// An unposted pick is retried every pass (bitcoin: every 15 s), so "no longer a play" is logged once per pick.
const _withheldLogged = new Set();

/**
 * The snapshot row an alert for `pick` may be written from, or null for no alert. A row
 * recheckMint verified this pass is used as is. Otherwise (a pick minted on an earlier pass
 * whose post failed) the row is read again now, and it must still be a play on the pick's side.
 * A pick whose strike is gone from the snapshot has no price to check, so it gets no alert.
 */
export async function recheckAlert(config, snap, pick, { fetchFresh = fetchFreshMarkets } = {}) {
  const row = findPickRow(snap.rows, pick);
  const side = String(pick.predicted_side ?? '').toUpperCase() === 'NO' ? 'BUY NO' : 'BUY YES';
  if (!row || row.direction !== side || row.quality_flag != null) {
    if (_withheldLogged.has(pick.pick_id)) return null;
    if (_withheldLogged.size > 1000) _withheldLogged.clear();
    _withheldLogged.add(pick.pick_id);
    const yes = Number(pick.market_price_at_pick);
    logFailure(config, {
      strike: row?.strike ?? pick.regime_tags?.strike,
      side,
      before: Number.isFinite(yes) ? `${Math.round(yes * 1000) / 10}c at the pick` : 'unknown at the pick',
      after: row ? book(row.kalshi_yes_bid, row.kalshi_yes_ask) : 'not in the snapshot',
      reason: 'no alert: no longer a play',
    });
    return null;
  }
  if (snap.mintVerified?.has(String(row.strike))) return row;
  const passed = await rereadRows(config, snap, [row], { fetchFresh, mintOnly: false });
  return passed.has(String(row.strike)) ? row : null;
}
