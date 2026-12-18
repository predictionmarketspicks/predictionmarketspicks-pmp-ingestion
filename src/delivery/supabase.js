// Supabase writer — single source of upserts into commodity_edge_signals.
// Uses the service role key (RLS bypass) — engine writes only, never reads
// production user data through this client.
//
// Bridge week: WRITER_TAG=delayed_test gates rows out of front-end reads.
// Mon/Tue Massive Advanced cutover = flip env var to 'intraday'. Zero code change.

import { createClient } from '@supabase/supabase-js';

let _client = null;

export function getClient() {
  if (_client) return _client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set');
  _client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'X-Pmp-Engine': 'pmp-ingestion' } },
  });
  return _client;
}

function writerTag() {
  const t = process.env.WRITER_TAG || 'delayed_test';
  if (!['daily', 'intraday', 'delayed_test'].includes(t)) {
    throw new Error(`invalid WRITER_TAG: ${t}`);
  }
  return t;
}

// Upsert all rows in one batch. Conflict on the table's UNIQUE
// (commodity, snapshot_date, event_ticker, strike). snapshot_date is generated
// from snapshot_at server-side. Intraday writes during the same UTC day update
// the row in place rather than appending.
//
// Write-throttle (handoffs/COST_AND_NEWSLETTER_TEARDOWN_2026-05-18.md §2.4):
// drop rows where (commodity, event_ticker, strike) was last persisted <30s
// ago AND edge moved <0.5pp from the persisted value. The in-memory state
// served to readers stays real-time — only the DB write rate is throttled.
// Caps Supabase write IO on the 5s real-time poll cadence without dropping
// any actionable signal.
const _lastWritePerKey = new Map(); // key → { ts, edgePp }
const WRITE_MIN_INTERVAL_MS = 30_000;
const WRITE_MIN_EDGE_DELTA = 0.005; // 0.5pp (edge_pp is a fraction)

function _shouldPersist(row) {
  const key = `${row.commodity}|${row.event_ticker}|${row.strike}`;
  const prev = _lastWritePerKey.get(key);
  const now = Date.now();
  const edge = row.edge_pp;
  if (!prev) return { write: true, key };
  if (now - prev.ts >= WRITE_MIN_INTERVAL_MS) return { write: true, key };
  if (edge != null && prev.edgePp != null && Math.abs(edge - prev.edgePp) >= WRITE_MIN_EDGE_DELTA) {
    return { write: true, key };
  }
  if (edge != null && prev.edgePp == null) return { write: true, key };
  return { write: false, key };
}

/** One row per metal per 15-minute boundary: the spot in effect AT the boundary
 *  (feeds/pyth.js markSettleBoundary). Scored against Kalshi's settlement prints
 *  by the site repo's scripts/check-metals-spot-proxy.mjs. Idempotent on
 *  (commodity, mark_at). */
export async function recordMetalsSpotMark(m) {
  const sb = getClient();
  const { error } = await sb.from('metals_spot_marks').upsert({
    commodity: m.commodity,
    mark_at: m.markAt,
    spot: m.spot,
    source: m.source,
    tick_at: m.tickAt,
    half_spread: m.halfSpread,
  }, { onConflict: 'commodity,mark_at', ignoreDuplicates: true });
  if (error) throw new Error(`metals_spot_marks: ${error.message}`);
}

/**
 * KXBTC15M book rows every 5s (feeds/kalshi-btc15m.js) — ONE multi-row insert per
 * 15s flush. PK (market_ticker, observed_at) makes a retried flush idempotent.
 */
export async function insertFifteenMinBookRows(rows) {
  if (!rows?.length) return;
  const { error } = await getClient()
    .from('fifteen_min_book_5s')
    .upsert(rows, { onConflict: 'market_ticker,observed_at', ignoreDuplicates: true });
  if (error) throw new Error(`fifteen_min_book_5s: ${error.message}`);
}

/** Per-window first touch per side per level; written once, when the window rolls off. */
export async function insertFifteenMinFirstTouch(rows) {
  if (!rows?.length) return;
  const { error } = await getClient()
    .from('fifteen_min_first_touch')
    .upsert(rows, { onConflict: 'event_ticker,side,level_c', ignoreDuplicates: true });
  if (error) throw new Error(`fifteen_min_first_touch: ${error.message}`);
}

/**
 * R-AVG-LOCK decision rows (engine/btc15m-lock.js), ≤ 5 per KXBTC15M window. z and the
 * locked share only — never an index value. The PK makes a retried flush idempotent.
 */
export async function insertBtc15mLockObs(rows) {
  if (!rows?.length) return;
  const { error } = await getClient()
    .from('btc15m_lock_obs')
    .upsert(rows, { onConflict: 'event_ticker,checkpoint_s,model_version', ignoreDuplicates: true });
  if (error) throw new Error(`btc15m_lock_obs: ${error.message}`);
}

/**
 * KXBTC15M tape, one row per (market, 10s bucket, taker side) — aggregated by
 * aggregateTrades(). The PK makes a retried flush idempotent.
 */
export async function insertFifteenMinTrades(rows) {
  if (!rows?.length) return;
  const { error } = await getClient()
    .from('fifteen_min_trades_10s')
    .upsert(rows, { onConflict: 'market_ticker,bucket_at,taker_side', ignoreDuplicates: true });
  if (error) throw new Error(`fifteen_min_trades_10s: ${error.message}`);
}

// ── max-entry column tolerance (2026-10-23) ──────────────────────────────────
const ENTRY_COLS = ['max_entry_cents', 'min_entry_cents'];
const ENTRY_COLS_REPROBE_MS = 10 * 60_000;
let _entryColsMissingUntil = 0;
function _entryColsMissing() {
  return Date.now() < _entryColsMissingUntil;
}
export function stripEntryCols(r) {
  if (!ENTRY_COLS.some((k) => k in r)) return r;
  const out = { ...r };
  for (const k of ENTRY_COLS) delete out[k];
  return out;
}
export function isMissingEntryColError(error) {
  const msg = `${error?.message ?? ''} ${error?.details ?? ''} ${error?.hint ?? ''}`;
  return ENTRY_COLS.some((k) => msg.includes(k));
}

export async function upsertCommodityEdgeRows(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const tag = writerTag();
  const toWrite = [];
  let throttled = 0;
  for (const r of rows) {
    const { write, key } = _shouldPersist(r);
    if (write) {
      // A row that names its own type (bitcoin's 'after_hours' price-action read, site handoff B1) keeps it; every
      // other row takes the writer tag exactly as before.
      toWrite.push({ ...r, snapshot_type: r.snapshot_type ?? tag, _throttleKey: key });
    } else {
      throttled++;
    }
  }
  if (toWrite.length === 0) {
    return { count: 0, tag, throttled };
  }
  // Strip the internal throttle key from the rows before upsert.
  const stamped = toWrite.map(({ _throttleKey, ...r }) => (_entryColsMissing() ? stripEntryCols(r) : r));
  const sb = getClient();
  let { data, error } = await sb
    .from('commodity_edge_signals')
    .upsert(stamped, { onConflict: 'commodity,snapshot_date,event_ticker,strike' })
    .select('id');
  // max_entry_cents / min_entry_cents ship before their DDL is guaranteed applied.
  // An upsert naming an unknown column fails the WHOLE write, so on that one error
  // retry without them and stop sending them for a while (re-probe every 10 min).
  if (error && isMissingEntryColError(error)) {
    _entryColsMissingUntil = Date.now() + ENTRY_COLS_REPROBE_MS;
    console.warn('[supabase] max_entry columns not on commodity_edge_signals yet — writing without them');
    ({ data, error } = await sb
      .from('commodity_edge_signals')
      .upsert(stamped.map(stripEntryCols), { onConflict: 'commodity,snapshot_date,event_ticker,strike' })
      .select('id'));
  }
  if (error) throw new Error(`commodity_edge_signals upsert: ${error.message}`);
  // Record successful writes for the throttle window.
  const writeTs = Date.now();
  for (const r of toWrite) {
    _lastWritePerKey.set(r._throttleKey, { ts: writeTs, edgePp: r.edge_pp ?? null });
  }
  return { count: data?.length ?? 0, tag, throttled };
}

// Append-only intraday history (silver/gold/oil). Slim projection of the same
// row objects the primary upsert consumes. onConflict + ignoreDuplicates makes
// re-fires idempotent; a duplicate (commodity,snapshot_at,event_ticker,strike)
// is a no-op. Rolled up nightly into commodity_edge_daily, pruned at 45 days
// (site migration 20261023120000).
// Never called for bitcoin (15s cadence would bloat) — gated by config in index.js.
export async function insertCommodityEdgeIntraday(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const slim = rows.map((r) => ({
    snapshot_at: r.snapshot_at,
    commodity: r.commodity,
    event_ticker: r.event_ticker,
    event_close_at: r.event_close_at,
    strike: r.strike,
    spot_price: r.spot_price,
    kalshi_yes: r.kalshi_yes,
    kalshi_volume_24h: r.kalshi_volume_24h,
    options_prob: r.options_prob,
    prob_physical: r.prob_physical,
    fused_edge_pp: r.fused_edge_pp,
    direction: r.direction,
    confidence: r.confidence,
    options_iv: r.options_iv,
    quality_flag: r.quality_flag,
    pass_reason: r.pass_reason ?? null,
    // Horizon calibration (METALS_EDGE_VARIANCE_CLOCK_2026-10-23 PART 4): the book
    // and the shadow clock probability, so 11 AM / 2 PM studies can score spread-aware
    // and score prob_clock. prob_clock is null off gold/silver and when no clock exists.
    kalshi_yes_bid: r.kalshi_yes_bid ?? null,
    kalshi_yes_ask: r.kalshi_yes_ask ?? null,
    prob_clock: r.prob_clock ?? null,
    // Site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1 step 5 (column added by the site's B2 migration):
    // 'after_hours' for bitcoin's price-action read, the writer tag for everything else.
    snapshot_type: r.snapshot_type ?? writerTag(),
  }));
  const sb = getClient();
  const { data, error } = await sb
    .from('commodity_edge_intraday')
    .upsert(slim, {
      onConflict: 'commodity,snapshot_at,event_ticker,strike',
      ignoreDuplicates: true,
    })
    .select('id');
  if (error) throw new Error(`commodity_edge_intraday insert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// Daily dealer-gamma snapshot. UNIQUE (commodity, snapshot_date) — intraday
// ticks during the same UTC day update the row in place; tomorrow gets a new
// one. Failures are logged, not thrown — gamma is a secondary signal and a
// missed write must never block the primary edge upsert.
//
// snapshot_date defaults to today UTC. spot_price + gamma_neutral_price are
// in the underlying ETF's units (SLV/GLD/USO), matching legacy behavior so
// the readers in lib/tools/gamma-snapshot.ts don't need a units update.
export async function upsertGammaSnapshot({
  commodity,
  etfSpot,
  netDealerGamma,
  gammaNeutralPrice,
  gammaEnvironment,
  signalModifier,
  snapshotDate,
}) {
  if (!commodity || !(etfSpot > 0)) return { ok: false, reason: 'invalid_input' };
  const date = snapshotDate || new Date().toISOString().slice(0, 10);
  const sb = getClient();
  const { error } = await sb
    .from('commodity_gamma_snapshots')
    .upsert(
      {
        commodity,
        snapshot_date: date,
        spot_price: etfSpot,
        net_dealer_gamma: netDealerGamma,
        gamma_neutral_price: gammaNeutralPrice,
        gamma_environment: gammaEnvironment,
        signal_modifier: signalModifier,
      },
      { onConflict: 'commodity,snapshot_date' },
    );
  if (error) {
    console.error(`[commodity_gamma_snapshots] upsert failed for ${commodity}: ${error.message}`);
    return { ok: false, reason: error.message };
  }
  return { ok: true, date };
}

// ---------- posted_alerts (Phase 3) ----------
//
// Cross-scanner dedup. Engine + Edge Functions all write the same alert_keys,
// so posted_alerts is the canonical "did we already alert on this in the last
// N hours?" check. 24h cooldown for movers (matches the Edge Function it
// replaces); 6h cooldown for commodity edges (matches the commodity-edge cron
// cadence).
//
// On dedup-query failure we fall through to "post unfiltered" — a noisy
// re-alert is less harmful than missing one entirely if posted_alerts itself
// goes down.

export async function filterAlreadyPostedKeys(alertKeys, { hoursWindow = 24 } = {}) {
  if (!alertKeys || alertKeys.length === 0) return new Set();
  const sb = getClient();
  const cutoff = new Date(Date.now() - hoursWindow * 3600_000).toISOString();
  const { data, error } = await sb
    .from('posted_alerts')
    .select('alert_key')
    .in('alert_key', alertKeys)
    .gte('posted_at', cutoff);
  if (error) {
    console.warn('[posted_alerts] dedup query failed, posting unfiltered:', error.message);
    return new Set();
  }
  return new Set((data ?? []).map((r) => r.alert_key));
}

// The pick the mint trigger graded for this event (first crossing wins — GATE 3),
// or null. Served by picks_source_row_prefix_idx. Never throws.
export async function fetchMintedPickForEvent(toolSlug, commodity, eventTicker) {
  if (!eventTicker) return null;
  const sb = getClient();
  const base = 'pick_id, source_row_id, predicted_side, predicted_prob, market_price_at_pick, edge_pp, confidence_tier, regime_tags';
  const q = (cols) => sb
    .from('tool_picks')
    .select(cols)
    .eq('tool_slug', toolSlug)
    .eq('source_table', 'commodity_edge_signals')
    .like('source_row_id', `${commodity}:${eventTicker}:%`)
    .order('picked_at', { ascending: true })
    .limit(1);
  let { data, error } = await q(`${base}, max_entry_cents, min_entry_cents`);
  if (error && isMissingEntryColError(error)) ({ data, error } = await q(base));
  if (error) {
    console.warn('[tool_picks] minted-pick read failed:', error.message);
    return null;
  }
  return data?.[0] ?? null;
}

/**
 * Loop v2 (EDGE_LOOP_V2 §2 "register"): write regime_tags.rules / hot_pot onto the minted
 * pick, merged into whatever the mint already stamped. Idempotent (skips when the tags are
 * already there); never throws — a tag miss must not stop the alert.
 */
export async function tagMintedPick(pick, tags) {
  if (!pick?.pick_id || !tags) return false;
  const rules = Array.isArray(tags.rules) ? tags.rules : [];
  const hotPot = tags.hot_pot ?? null;
  if (rules.length === 0 && hotPot == null) return false;
  const existing = pick.regime_tags && typeof pick.regime_tags === 'object' ? pick.regime_tags : {};
  const same = JSON.stringify(existing.rules ?? []) === JSON.stringify(rules) && (existing.hot_pot ?? null) === hotPot;
  if (same) return false;
  const next = { ...existing, rules };
  if (hotPot != null) next.hot_pot = hotPot;
  const { error } = await getClient().from('tool_picks').update({ regime_tags: next }).eq('pick_id', pick.pick_id);
  if (error) {
    console.warn('[tool_picks] rule tag write failed:', error.message);
    return false;
  }
  pick.regime_tags = next;
  return true;
}

// #market-movers repost ledger (F3): the latest feed_performance movers row
// per EVENT in the window → Map<eventKey, { market_id, alert_price }>.
// eventKey = market_id minus its last '-' segment (Kalshi's event ticker).
// On a read failure returns an empty Map (post unfiltered) — with 2 posts a
// day a repeat is cheaper than a silent feed.
export function latestMoverPostByEvent(rows) {
  const out = new Map();
  for (const r of rows ?? []) {
    const id = String(r.market_id ?? '');
    const i = id.lastIndexOf('-');
    const ev = i > 0 ? id.slice(0, i) : id;
    if (!ev) continue;
    const cur = out.get(ev);
    if (!cur || String(r.created_at) > String(cur.created_at)) {
      out.set(ev, { market_id: id, alert_price: Number(r.alert_price), created_at: r.created_at });
    }
  }
  return out;
}

export async function fetchRecentMoverPosts({ hoursWindow = 24 } = {}) {
  try {
    const sb = getClient();
    const cutoff = new Date(Date.now() - hoursWindow * 3600_000).toISOString();
    const { data, error } = await sb
      .from('feed_performance')
      .select('market_id, alert_price, created_at')
      .eq('feed_type', 'market_movers')
      .gte('created_at', cutoff)
      .limit(1000);
    if (error) throw error;
    return latestMoverPostByEvent(data);
  } catch (err) {
    console.warn('[movers] repost-ledger read failed, posting unfiltered:', err?.message || err);
    return new Map();
  }
}

// Upsert posted-alert rows. onConflict on alert_key — same key + a fresh
// posted_at extends the cooldown window, which is the desired behavior.
export async function recordPostedAlerts(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { error } = await sb
    .from('posted_alerts')
    .upsert(rows, { onConflict: 'alert_key' });
  if (error) {
    console.error('[posted_alerts] upsert failed:', error.message);
    return { count: 0 };
  }
  return { count: rows.length };
}

// ---------- macro_market_snapshots (Session 2) ----------
//
// Append-only time series of Kalshi macro markets. One row per (ticker,
// snapshot_at). The table's UNIQUE index on (ticker, snapshot_at) collapses
// retries that land on the same instant, so we use upsert + ignoreDuplicates
// to make the write idempotent at the millisecond.
//
// Failures throw — the engine logs and moves on. Loss of a single 5min
// snapshot is acceptable; the next tick fills in.
export async function insertMacroSnapshots(rows, { snapshotAt } = {}) {
  if (!rows || rows.length === 0) return { count: 0 };
  const stamp = snapshotAt || new Date().toISOString();
  const stamped = rows.map((r) => ({ ...r, snapshot_at: stamp }));
  const sb = getClient();
  const { data, error } = await sb
    .from('macro_market_snapshots')
    .upsert(stamped, { onConflict: 'ticker,snapshot_at', ignoreDuplicates: true })
    .select('id');
  if (error) throw new Error(`macro_market_snapshots upsert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// ---------- kalshi_gas_strikes (Oracle Gas Edge) ----------
//
// Append-only time series of Kalshi gas markets (KXAAAGASD daily +
// KXAAAGASM monthly). Sibling to macro_market_snapshots — same shape, same
// failure model. The table has a UNIQUE index on (ticker, captured_at), so
// upsert + ignoreDuplicates makes the write idempotent at the millisecond.
//
// Failures throw — engine logs and the next 5min/15min tick retries; a missed
// snapshot is acceptable. The /tools/oracle-gas dashboard tolerates a 30min
// gap before showing a stale-data warning.
export async function insertKalshiGasStrikes(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { data, error } = await sb
    .from('kalshi_gas_strikes')
    .upsert(rows, { onConflict: 'ticker,captured_at', ignoreDuplicates: true })
    .select('id');
  if (error) throw new Error(`kalshi_gas_strikes upsert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// ---------- polymarket_market_snapshots (Polymarket Session A) ----------
//
// Append-only time series of Polymarket Gamma markets. Sibling to
// macro_market_snapshots — same shape (one row per scan, batch upsert), same
// failure model (throw on insert error so the engine logs and the next tick
// retries; a missed 5min snapshot is acceptable).
//
// onConflict on (condition_id, snapshot_at) collapses retries that land on the
// same instant — ignoreDuplicates lets the writer be idempotent at the ms.
export async function insertPolymarketSnapshots(rows, { snapshotAt } = {}) {
  if (!rows || rows.length === 0) return { count: 0 };
  const stamp = snapshotAt || new Date().toISOString();
  const stamped = rows.map((r) => ({ ...r, snapshot_at: stamp }));
  const sb = getClient();
  // ⛔ CHUNKED. The US feed writes ~6,000 rows per tick, and one statement that
  // size against this table's indexes intermittently hit PostgREST's 8s
  // statement_timeout (authenticator role) — the batch was lost whole and
  // /health went red. 1,000-row statements each run well inside the timeout; a
  // failed chunk throws after the earlier chunks landed, and the next tick
  // refills (ignoreDuplicates keeps a retry idempotent).
  let count = 0;
  for (let i = 0; i < stamped.length; i += SNAPSHOT_CHUNK_ROWS) {
    count += await upsertSnapshotChunk(sb, stamped.slice(i, i + SNAPSHOT_CHUNK_ROWS), i);
  }
  return { count };
}

const SNAPSHOT_CHUNK_ROWS = 1000;

// Seed for the Polymarket US change-only writer: the latest venue='us' row per
// condition_id written since `sinceIso`. Only rows inside the heartbeat window
// matter — anything older is due a heartbeat write regardless — so the window
// bounds the read.
//
// ⛔ PostgREST caps every read at 1,000 rows, silently. Paged with .range(),
// ORDERED on a unique key: (snapshot_at DESC, condition_id ASC) is unique
// because (condition_id, snapshot_at) is the table's unique index. Newest
// first, so the first row seen per condition_id is its latest.
export async function fetchLatestUsSnapshots({ sinceIso, pageSize = 1000, maxRows = 400_000 } = {}) {
  if (!sinceIso) throw new Error('fetchLatestUsSnapshots: sinceIso required');
  const sb = getClient();
  const latest = new Map();
  let scanned = 0;
  for (let from = 0; from < maxRows; from += pageSize) {
    const { data, error } = await sb
      .from('polymarket_market_snapshots')
      .select('condition_id, best_bid, best_ask, last_trade_price, snapshot_at')
      .eq('venue', 'us')
      .gte('snapshot_at', sinceIso)
      .order('snapshot_at', { ascending: false })
      .order('condition_id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`polymarket_market_snapshots seed read (from ${from}): ${error.message}`);
    const page = data ?? [];
    scanned += page.length;
    for (const r of page) {
      if (!latest.has(r.condition_id)) latest.set(r.condition_id, r);
    }
    if (page.length < pageSize) break;
  }
  return { latest, scanned };
}

async function upsertSnapshotChunk(sb, chunk, offset) {
  const { data, error } = await sb
    .from('polymarket_market_snapshots')
    // defaultToNull:false — a bulk upsert sends the UNION of the rows' keys, and
    // PostgREST fills a key a row lacks with NULL unless told to use the column
    // default. International rows omit `venue` (NOT NULL DEFAULT 'international');
    // US rows set 'us'. Today each call carries one venue, but a mixed batch would
    // hand the international rows venue=NULL and fail the whole insert. The site
    // repo's 0c0b15f6 is the same fix for the same class.
    .upsert(chunk, { onConflict: 'condition_id,snapshot_at', ignoreDuplicates: true, defaultToNull: false })
    .select('id');
  if (error) throw new Error(`polymarket_market_snapshots upsert (rows ${offset}–${offset + chunk.length - 1}): ${error.message}`);
  return data?.length ?? 0;
}

// ---------- tail_candidates (Live Longshot Scanner Phase 2) ----------
//
// Append-only firehose of tail observations (price ≤0.10 OR ≥0.90 with
// $10K+ event volume). Each row is a 5/15min poll snapshot of one market on
// one side. The tail-edge-compute Supabase edge fn reads a 6h rolling window
// to score persistence. 14d TTL via pg_cron cleanup.
//
// No UNIQUE constraint — append-only by design. Failures DO NOT throw: the
// caller has already written the canonical snapshot row, and a tail-side write
// loss costs us one observation in a many-per-day stream. The next 5/15min
// tick refills.
export async function insertTailCandidates(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { data, error } = await sb.from('tail_candidates').insert(rows).select('id');
  if (error) {
    console.warn(`[tail_candidates] insert failed: ${error.message}`);
    return { count: 0, error: error.message };
  }
  return { count: data?.length ?? 0 };
}

// ---------- world_cup_market_snapshot (WC PR 3) ----------
//
// Append-only time series of WC market quotes from kalshi/polymarket/
// draftkings (DK consensus via The Odds API). One row per (entity_id, kind,
// platform) per scan. Engine runs every 30min; the table has no UNIQUE
// constraint, so plain insert (not upsert). 30-day retention is enforced by
// pg_cron jobid 75 (created in PR 1).
//
// Failures throw so the engine logs and the next 30min tick retries; a
// missed snapshot is acceptable.
export async function insertWorldCupMarketSnapshots(rows, { snapshotAt } = {}) {
  if (!rows || rows.length === 0) return { count: 0 };
  const stamp = snapshotAt || new Date().toISOString();
  const stamped = rows.map((r) => ({ ...r, snapshot_at: stamp }));
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_market_snapshot')
    .insert(stamped)
    .select('id');
  if (error) throw new Error(`world_cup_market_snapshot insert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// ---------- world_cup_simulation_latest / world_cup_market_latest reads (PR 4) ----------
//
// PR 4 mispricing engine joins these two matviews. Both are kept fresh by
// upstream writers: the nightly Python sim refreshes simulation_latest via
// refresh_world_cup_latest_matviews(); the Fly engine refreshes market_latest
// + mispricings_latest via refresh_world_cup_market_matviews() (companion
// migration 20260506_wc_market_matview_refresh_rpc.sql).

export async function fetchWcSimulationLatest() {
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_simulation_latest')
    .select('entity_id, kind, sim_run_id, sim_pct, sim_american_odds, sim_ran_at, metadata');
  if (error) throw new Error(`world_cup_simulation_latest read: ${error.message}`);
  return data || [];
}

export async function fetchWcMarketLatest() {
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_market_latest')
    .select(
      'entity_id, kind, platform, ticker_or_id, yes_price_cents, volume_24h, price_change_24h_pp, liquidity, url, snapshot_at, as_of_age_seconds',
    );
  if (error) throw new Error(`world_cup_market_latest read: ${error.message}`);
  return data || [];
}

// Append-only insert into world_cup_mispricings. One row per (entity, kind,
// computed_at) — every tick is a distinct detection event. _latest matview
// collapses by (entity_id, kind). 30-day TTL via pg_cron jobid created in
// PR 1 schema migration.
//
// Failures throw — engine logs and skips the Discord/feed_performance side
// effects so we don't double-post on a retry that succeeds writing later.
export async function insertWcMispricings(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_mispricings')
    .insert(rows)
    .select('id');
  if (error) throw new Error(`world_cup_mispricings insert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// Refresh world_cup_market_latest + world_cup_mispricings_latest via the
// security-definer RPC (companion migration). Sim-side matviews are owned by
// the nightly Python sim and not touched here.
export async function refreshWcMarketMatviews() {
  const sb = getClient();
  const { error } = await sb.rpc('refresh_world_cup_market_matviews');
  if (error) throw new Error(`refresh_world_cup_market_matviews: ${error.message}`);
  return { ok: true };
}

// Read top-N from world_cup_mispricings_latest, optionally filtered by tier
// and ordered by abs_edge_pp desc. PR 5 widget payload writer reads
// tier='STRONG' limit=5.
export async function fetchWcMispricingsLatest({ tier, limit = 5 } = {}) {
  const sb = getClient();
  let q = sb
    .from('world_cup_mispricings_latest')
    .select(
      'entity_id, kind, display_platform, sim_pct, market_pct, edge_pp, abs_edge_pp, tier, market_volume_24h, computed_at, metadata',
    )
    .order('abs_edge_pp', { ascending: false })
    .limit(limit);
  if (tier) q = q.eq('tier', tier);
  const { data, error } = await q;
  if (error) throw new Error(`world_cup_mispricings_latest read: ${error.message}`);
  return data || [];
}

// Generic V2 widget_payloads upsert. Same envelope across the listed variants
// (the renderer differentiates via ctx.variant). Used by the WC payload writer
// (PR 5) and any future Fly-side V2 writer.
export async function upsertWidgetPayloads(slug, envelope, variants = ['hero', 'sidebar']) {
  if (!slug) throw new Error('widget_payloads: slug required');
  if (!envelope) throw new Error('widget_payloads: envelope required');
  const sb = getClient();
  const updated_at = new Date().toISOString();
  const rows = variants.map((variant) => ({
    widget_slug: slug,
    variant,
    payload: envelope,
    updated_at,
  }));
  const { error } = await sb
    .from('widget_payloads')
    .upsert(rows, { onConflict: 'widget_slug,variant' });
  if (error) throw new Error(`widget_payloads upsert ${slug}: ${error.message}`);
  return { count: rows.length };
}

// ---------- world_cup_results (Result Autofeed Phase 2) ----------
//
// Durable home for completed group-stage scores from the ESPN scan. Closes
// "Lag A" — a settled match lands in the DB within one 30-min scan instead of
// waiting on a human JSON commit + redeploy. Score + status only; the
// hand-maintained JSON stays authoritative for editorial and wins on conflict
// at read time (scripts/wc/results.py + the site overlay).
//
// handoffs/WC_RESULT_AUTOFEED_2026-06-18.md.

// Which of these match_ids are ALREADY FT in the table? Used to debounce the
// sim-rerun dispatch so only newly-settled matches fire it. On query failure we
// return an empty Set → the upsert is still idempotent, but the dispatch may
// fire an extra time (harmless; the workflow is concurrency-collapsed).
export async function fetchExistingWcFtIds(ids) {
  if (!ids || ids.length === 0) return new Set();
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_results')
    .select('match_id')
    .in('match_id', ids)
    .eq('status', 'FT');
  if (error) {
    console.warn('[world_cup_results] existing-FT query failed:', error.message);
    return new Set();
  }
  return new Set((data ?? []).map((r) => r.match_id));
}

// Idempotent upsert keyed on match_id. settled_at is intentionally omitted from
// the row so it keeps its original insert default on every later re-upsert
// (the first-settle timestamp must not drift). updated_at is bumped each write.
export async function upsertWcResults(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { data, error } = await sb
    .from('world_cup_results')
    .upsert(rows, { onConflict: 'match_id' })
    .select('match_id');
  if (error) throw new Error(`world_cup_results upsert: ${error.message}`);
  return { count: data?.length ?? 0 };
}

// Write feed_performance rows for backtest scoring. feed_type chosen by caller
// ('market_movers', 'commodity_edge', 'world_cup'). Errors are logged but not
// thrown — a missed performance row doesn't block the user-facing Discord
// post.
export async function recordFeedPerformance(rows) {
  if (!rows || rows.length === 0) return { count: 0 };
  const sb = getClient();
  const { error } = await sb.from('feed_performance').insert(rows);
  if (error) {
    console.error('[feed_performance] insert failed:', error.message);
    return { count: 0 };
  }
  return { count: rows.length };
}

// ---------- market_positioning_signals (Market Positioning Layer) ----------
//
// Positioning signal (OI trend + volume turnover; order-book imbalance is
// Phase 2) for the Kalshi macro/politics/sports watchlist. All the z-score /
// state / modifier math lives in the Postgres function so the engine never
// pulls the 20-session history for ~1600 tickers into JS on every 5min tick —
// it just fires the RPC, which reads the trailing rollup out of
// macro_market_snapshots and upserts today's row per ticker. Returns the row
// count so the caller can be loud on a silent 0-row no-op.
export async function computeMarketPositioning({ snapshotDate } = {}) {
  const sb = getClient();
  const { data, error } = await sb.rpc(
    'compute_market_positioning',
    snapshotDate ? { p_date: snapshotDate } : {},
  );
  if (error) throw new Error(`compute_market_positioning: ${error.message}`);
  return { count: typeof data === 'number' ? data : 0 };
}

// ---------- fifteen_min_settles / _shadow_ticks (Gold/Silver 15-Min Phase 2) ----------
//
// The observation upsert is a Postgres function because the "first flag wins,
// max is a GREATEST, open snapshot is immutable" logic has to be correct across
// engine restarts — expressing that through supabase-js upsert semantics would
// silently rewrite history when the engine redeploys mid-window.
//
// Spec: prediction-marketspicks/handoffs/GOLD_SILVER_15M_EDGE_2026-08-05.md §6.
export async function recordFifteenMinObservation(o) {
  const sb = getClient();
  const { error } = await sb.rpc('record_fifteen_min_observation', {
    p_commodity: o.commodity,
    p_series: o.series,
    p_event_ticker: o.eventTicker,
    p_market_ticker: o.marketTicker,
    p_window_open: o.windowOpen,
    p_window_close: o.windowClose,
    p_strike: o.strike,
    p_mid_cents: o.midCents,
    p_fair: o.fair,
    p_sigma: o.sigma,
    p_divergence_pp: o.divergencePp,
    p_band_pp: o.bandPp,
    p_tau_s: o.tauS,
    p_volume_fp: o.volumeFp,
    p_oi_fp: o.oiFp,
    // Research only — the UNCLAMPED sigma, so the [SIGMA_MIN, SIGMA_MAX] band
    // can be calibrated from its own history instead of only observed to be
    // hit. Nothing prices off it. Added 2026-09-10 with a DEFAULT NULL on the
    // RPC side so this deploy and that migration did not have to be atomic.
    p_sigma_raw: o.sigmaRaw ?? null,
    // The executable quote at t5 — both sides of the book — so a metals window
    // can be graded at a price someone could have traded. Until 2026-09-15 v1
    // had no such params and 7,371 gold/silver/wti windows were graded with no
    // executable quote. DEFAULT NULL on the RPC side (20260915130400) so this
    // deploy and that migration did not have to be atomic.
    p_yes_bid_cents: o.yesBidCents ?? null,
    p_yes_ask_cents: o.yesAskCents ?? null,
  });
  if (error) throw new Error(`record_fifteen_min_observation: ${error.message}`);
}

/**
 * v2 of the 15-minute observation writer: same upsert as v1 plus SPOT, both
 * sides of the book, and a model_version tag — and it logs a shadow tick on
 * EVERY call rather than only on a flag.
 *
 * v1 is deliberately left in place and unchanged; the metals engine still uses
 * it. Migrate metals to v2 only with a graded before/after, since the two write
 * different numbers of shadow ticks.
 *
 * Why this exists: fifteen_min_shadow_ticks.spot was NULL on all 149,889 rows
 * written by v1 — the RPC had no p_spot parameter and its INSERT never listed
 * the column, so three weeks of research data cannot re-price under any
 * alternative model. See handoffs/FIFTEEN_MIN_ENGINE_V2_2026-08-29.md §3.2.
 */
export async function recordFifteenMinObservationV2(o) {
  const sb = getClient();
  const { error } = await sb.rpc('record_fifteen_min_observation_v2', {
    p_commodity: o.commodity,
    p_series: o.series,
    p_event_ticker: o.eventTicker,
    p_market_ticker: o.marketTicker,
    p_window_open: o.windowOpen,
    p_window_close: o.windowClose,
    p_strike: o.strike,
    p_spot: o.spot ?? null,
    p_yes_bid_cents: o.yesBidCents ?? null,
    p_yes_ask_cents: o.yesAskCents ?? null,
    p_mid_cents: o.midCents,
    p_fair: o.fair,
    p_sigma: o.sigma,
    p_divergence_pp: o.divergencePp,
    p_band_pp: o.bandPp,
    p_tau_s: o.tauS,
    p_volume_fp: o.volumeFp,
    p_oi_fp: o.oiFp,
    p_model_version: o.modelVersion ?? null,
    // ⛔ INTERNAL ONLY (OPRA-class). The CF Benchmarks index this tick was priced
    // on, plus which feed it came from. These land in fifteen_min_shadow_ticks for
    // calibration — they never leave the database. `p_spot` above stays the PUBLIC
    // basket so `disp_pct` (derived from it inside the RPC) keeps the meaning the
    // A5 moneyness buckets were measured on.
    p_ref_spot: o.refSpot ?? null,
    p_spot_source: o.spotSource ?? null,
  });
  if (error) throw new Error(`record_fifteen_min_observation_v2: ${error.message}`);
}

/** Settled windows for a commodity. Gates whether a tool may publish a fair
 *  value at all: below the engine's threshold the payload stays shadow. */
export async function countGradedFifteenMinWindows(commodity) {
  const sb = getClient();
  const { count, error } = await sb
    .from('fifteen_min_settles')
    .select('id', { count: 'exact', head: true })
    .eq('commodity', commodity)
    .in('result', ['yes', 'no']);
  if (error) throw new Error(`count graded 15m windows: ${error.message}`);
  return count ?? 0;
}

/** Returns true when this call is the one that graded the window. */
export async function finalizeFifteenMinSettle(s) {
  const sb = getClient();
  const { data, error } = await sb.rpc('finalize_fifteen_min_settle', {
    p_commodity: s.commodity,
    p_event_ticker: s.eventTicker,
    p_settle_px: s.settlePx,
    p_result: s.result,
    p_volume_fp: s.volumeFp,
    p_oi_fp: s.oiFp,
  });
  if (error) throw new Error(`finalize_fifteen_min_settle: ${error.message}`);
  return data === true;
}

/**
 * Our own price read at the instant a Kalshi metals window settles.
 *
 * Kalshi publishes the print it settled on (`expiration_value`); this is the
 * other half of that comparison, and without it there is nothing to score. See
 * the migration note on settlement_spot_captures for why it cannot be
 * backfilled (Pyth's free historical-bars endpoint 404s on every path).
 *
 * ⛔ LAST WRITE WINS, and that is the CLOSEST read — but only because `lead_s`
 * falls monotonically as the window closes and the tick loop is sequential. The
 * upsert itself is unconditional; there is no comparison in the conflict clause.
 * If ticks ever run concurrently, or a retry replays an older tick, this stops
 * being true and the row can regress to a worse read. `lead_s` is stored so that
 * is visible in the data instead of silently averaged in — check it before
 * trusting a capture, and add an explicit `where excluded.lead_s < …` guard here
 * if the loop ever goes concurrent. A read 25s early is a materially worse
 * estimate of a 1-minute candle close than one taken at 2s.
 */
export async function recordSettlementSpotCapture(o) {
  const sb = getClient();
  // ⛔ THE CONFLICT RULE IS OPPOSITE FOR THE TWO KINDS, on purpose.
  //   'settle' — later ticks OVERWRITE. lead_s falls as the close approaches, so
  //              the last write is the read nearest the settling instant.
  //   'signal' — the first qualifying tick WINS and later ones are ignored. A
  //              trader buys when the edge first appears; letting a later tick
  //              overwrite would silently record a better entry than anyone
  //              could have taken, which is backtest fiction.
  const kind = o.kind ?? 'settle';
  const { error } = await sb
    .from('settlement_spot_captures')
    .upsert(
      {
        commodity: o.commodity,
        series: o.series,
        kind,
        event_ticker: o.eventTicker ?? null,
        market_ticker: o.marketTicker ?? null,
        window_close_at: o.windowCloseAt,
        our_spot: o.ourSpot,
        spot_age_s: o.spotAgeS ?? null,
        lead_s: o.leadS ?? null,
        yes_bid_cents: o.yesBidCents ?? null,
        yes_ask_cents: o.yesAskCents ?? null,
        mid_cents: o.midCents ?? null,
        strike: o.strike ?? null,
        fair: o.fair ?? null,
        tau_s: o.tauS ?? null,
        // CF Benchmarks bitcoin (E2). `avg60s` is the 60-print settlement average
        // as WE recorded it — the number the contract actually settles on, which is
        // why the bitcoin scorecard scores it rather than an instantaneous tick.
        // `avgWindowSize` < 55 means CF was sparse and the average is suspect.
        // `source` is 'cf_ws' for a live observation; 'cf_rest_backfill' rows are
        // CALIBRATION ONLY and are excluded from the public scorecard.
        // ⛔ OPRA-class values. They live in this table and never leave the DB.
        avg_60s: o.avg60s ?? null,
        avg_window_size: o.avgWindowSize ?? null,
        source: o.source ?? null,
      },
      {
        onConflict: 'commodity,window_close_at,kind',
        ignoreDuplicates: kind === 'signal',
      },
    );
  if (error) throw new Error(`settlement_spot_captures upsert: ${error.message}`);
}

/** Event tickers for windows we have observed but not yet graded. */
export async function fetchUngradedFifteenMinWindows(commodity, { limit = 40 } = {}) {
  const sb = getClient();
  const { data, error } = await sb
    .from('fifteen_min_settles')
    .select('event_ticker, market_ticker, window_close_at')
    .eq('commodity', commodity)
    .is('result', null)
    .lt('window_close_at', new Date().toISOString())
    .order('window_close_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`fetch ungraded 15m windows: ${error.message}`);
  return data ?? [];
}

// Append-only options-chain capture.
// Spec: handoffs/BITCOIN_EDGE_DIRECTIONAL_THESIS_2026-09-09.md §5 step 1.
//
// The engines already fetch a full per-contract chain every pass and use it for
// exactly two things — one IV per strike for the smile, and one directionless
// net-dealer-gamma number — then discard the rest. Every directional signal the
// product wants lives in what gets discarded, and it cannot be reconstructed
// later without buying historical OPRA. This keeps it.
//
// ⛔ OPRA-class, internal calculation only. The table is RLS service-role-only
// with zero policies and is pre-banned from the site repo by lint:source-mask.
// Only DERIVED signals may ever publish. Bid/ask are deliberately NOT captured.
//
// Failures are LOGGED, NEVER THROWN. This is a passive recorder that must never
// be able to break an edge upsert or a Discord post — same posture as
// upsertGammaSnapshot. ignoreDuplicates makes a re-run idempotent.
export async function insertOptionsChainSnapshot({ commodity, underlying, snapshotAt, contracts }) {
  if (!commodity || !underlying || !Array.isArray(contracts) || contracts.length === 0) {
    return { ok: false, count: 0, reason: 'invalid_input' };
  }
  const at = snapshotAt instanceof Date ? snapshotAt.toISOString() : snapshotAt;
  const rows = [];
  for (const c of contracts) {
    if (c?.strike == null || !(c.strike > 0)) continue;
    if (c.contractType !== 'call' && c.contractType !== 'put') continue;
    rows.push({
      commodity,
      underlying,
      snapshot_at: at,
      underlying_price: c.underlyingPrice ?? null,
      // The chain's expirationDate is already a YYYY-MM-DD string.
      expiry: c.expirationDate ?? null,
      strike: c.strike,
      contract_type: c.contractType,
      iv: c.iv ?? null,
      delta: c.delta ?? null,
      // ⚠️ END-OF-DAY. Intraday flow lives in volume_24h, not here.
      open_interest: c.openInterest ?? null,
      volume_24h: c.volume24h ?? null,
    });
  }
  if (rows.length === 0) return { ok: false, count: 0, reason: 'no_valid_contracts' };

  const sb = getClient();
  const { data, error } = await sb
    .from('options_chain_snapshots')
    .upsert(rows, {
      onConflict: 'commodity,snapshot_at,expiry,strike,contract_type',
      ignoreDuplicates: true,
    })
    .select('id');
  if (error) {
    console.warn(`[options_chain_snapshots] insert failed for ${commodity}: ${error.message}`);
    return { ok: false, count: 0, reason: error.message };
  }
  return { ok: true, count: data?.length ?? 0 };
}

/**
 * Off-record Bitcoin Edge NO-side shadow (2026-10-24) → commodity_longshot_shadow,
 * reason 'no_side'. First qualifying crossing per event-day wins (ON CONFLICT DO
 * NOTHING on (tool_slug, event_day_key)); never a tool_picks row, never alerted,
 * never copied. Until the site migration admits reason 'no_side' the insert is
 * refused by the CHECK — the caller catches that, and nothing else is touched.
 */
const _noSideShadowWritten = new Set();
export async function insertNoSideShadow(rows) {
  const fresh = [];
  const seen = new Set();
  for (const r of rows ?? []) {
    if (_noSideShadowWritten.has(r.event_day_key) || seen.has(r.event_day_key)) continue;
    seen.add(r.event_day_key);
    fresh.push(r);
  }
  if (fresh.length === 0) return { count: 0 };
  const { error } = await getClient()
    .from('commodity_longshot_shadow')
    .upsert(fresh, { onConflict: 'tool_slug,event_day_key', ignoreDuplicates: true });
  if (error) throw new Error(`commodity_longshot_shadow (${fresh[0]?.reason ?? 'shadow'}): ${error.message}`);
  for (const r of fresh) _noSideShadowWritten.add(r.event_day_key);
  if (_noSideShadowWritten.size > 5000) _noSideShadowWritten.clear();
  return { count: fresh.length };
}
