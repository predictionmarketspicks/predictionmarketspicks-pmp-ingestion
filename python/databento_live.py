"""Databento OPRA Live sidecar.

Architecture: Python sidecar owns the raw TCP + DBN binary protocol to the
upstream live gateway via the official SDK. The Node engine (port 8080)
queries this process on localhost:9090 for the current chain.

Why a sidecar: no official Node SDK exists; the upstream protocol is raw
TCP + DBN binary records, not WebSocket. Porting that to Node would be
~1000 LOC of binary parsing with high parity risk against the official
client. A Python sidecar with the canonical SDK keeps the IV math + edge
methodology in Node (where the existing fallback solver in
src/engine/options.js already lives) while the binary-protocol layer
runs in a thoroughly-tested SDK.

Scope: multi-underlying (DATABENTO_SYMBOLS, default SLV.OPT). Subscribes
to OPRA.PILLAR for four schemas:
  - definition  → strike / expiry / contract type (one per instrument)
  - cmbp-1      → consolidated NBBO across all 18 options venues (the
                  workhorse — every quote update)
  - trades      → trade prints (last price + 24h rolling volume)
  - statistics  → daily EOD (open_interest for dealer-gamma weighting)
Holds the book in memory, exposes it as JSON on GET /chain/<underlying>.
Pre-filters far-dated instruments at the SDK callback (>DATABENTO_MAX_-
EXPIRY_DAYS, default 60) to keep GIL pressure off the reader thread on
peak-volume sessions.

Health: GET /health returns connectivity + tick counters. Node polls
this every 30s and routes it into observability/health.js so the existing
/health JSON contract on port 8080 surfaces sidecar liveness too.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import sys
import threading
import time
from collections import Counter, defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import databento as db


# --- config ------------------------------------------------------------

DATASET = "OPRA.PILLAR"
SYMBOLS = (os.environ.get("DATABENTO_SYMBOLS") or "SLV.OPT").split(",")
LISTEN_HOST = os.environ.get("DATABENTO_SIDECAR_HOST", "127.0.0.1")
LISTEN_PORT = int(os.environ.get("DATABENTO_SIDECAR_PORT", "9090"))

# Cap how far out an option's expiry must be to stay subscribed. OPRA's firehose
# is dominated by LEAPS and quarter-out contracts that the engine never trades
# (commodity-base.js filters to weekly/monthly near-term events). Dropping these
# at the SDK callback — before the queue, before the lock — keeps GIL pressure
# off the SDK reader thread on peak-volume days (OPEX, FOMC). Tunable via
# DATABENTO_MAX_EXPIRY_DAYS; 60 days covers every event ticker the Kalshi
# series currently lists, with a comfortable buffer.
MAX_EXPIRY_DAYS = int(os.environ.get("DATABENTO_MAX_EXPIRY_DAYS", "60"))

# Per-underlying expiry caps (site PERP_LIQUIDATION_ODDS U1). The index ETFs added for liquidation odds
# (SPY/QQQ/IWM) keep expiries out to 35 days so a 30-day horizon is bracketed by two real expiries; the
# commodity parents keep the global cap above, so their load does not change. Override with
# DATABENTO_MAX_EXPIRY_DAYS_BY_SYMBOL="SPY:35,QQQ:35".
def _parse_expiry_overrides(raw: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for part in (raw or "").split(","):
        sym, _, days = part.partition(":")
        if sym.strip() and days.strip().isdigit():
            out[sym.strip().upper()] = int(days.strip())
    return out


MAX_EXPIRY_DAYS_BY_SYMBOL: dict[str, int] = _parse_expiry_overrides(
    os.environ.get("DATABENTO_MAX_EXPIRY_DAYS_BY_SYMBOL") or "SPY:35,QQQ:35,IWM:35"
)


def _max_expiry_days(underlying: str | None) -> int:
    if underlying:
        return MAX_EXPIRY_DAYS_BY_SYMBOL.get(underlying.strip().upper(), MAX_EXPIRY_DAYS)
    return MAX_EXPIRY_DAYS

# 24h trade-volume window. Rolling sum keyed by (instrument_id) over deque
# of (ts_ns, size). The bound here caps memory if a strike sees pathological
# print rates — older entries get evicted lazily on read.
VOLUME_WINDOW_NS = 24 * 60 * 60 * 1_000_000_000

# Volume-counter warmup. The rolling sum only represents trades observed
# *since the sidecar process started* — it's an artificially low estimate
# of true 24h volume until the sidecar has been running for the full window.
# Below this uptime threshold, _rolling_volume returns None so downstream
# quality filters (Node passesQualityFilters dropping strikes with
# volume24h < OPTION_QUALITY_MIN_VOLUME) treat the value as unknown via
# their null-passthrough branch. Without this, every fresh restart silently
# empties the filtered chain for ~30–60 min until volume accumulates above
# the threshold, which kept gold/oil/silver/bitcoin from writing rows
# post-deploy. 1 hour gives the rolling window enough trade flow to
# distinguish active strikes from dust without being overly conservative.
VOLUME_WARMUP_NS = 60 * 60 * 1_000_000_000

# Worker batching. The SDK callback thread enqueues raw records onto
# _record_queue and returns immediately — this is the only thing that keeps
# Databento from declaring us a "slow client" on peak-volume days (OPEX, etc).
# A dedicated worker thread drains the queue and applies book updates under
# the lock in batches of up to QUEUE_BATCH records per acquisition so we
# amortize lock cost across many quotes. SimpleQueue is lock-free + unbounded;
# if the worker ever falls catastrophically behind, memory growth surfaces in
# /health (queue_depth) long before it OOMs the machine.
QUEUE_BATCH = 512
QUEUE_DRAIN_IDLE_SLEEP_S = 0.001

# Per-instrument quote decimation. First record per instrument_id always
# lands; subsequent records arriving within QUOTE_MIN_INTERVAL_NS are dropped
# in the SDK callback hot path. The Node engine samples the chain once per
# snapshot (60s in burst mode, 5min otherwise) so we don't need every NBBO
# update — collapsing intra-window chatter is the cheapest way to keep
# Databento from flagging us as a slow client. Tunable via DATABENTO_DECIMATE_MS.
QUOTE_MIN_INTERVAL_NS = int(os.environ.get("DATABENTO_DECIMATE_MS", "500")) * 1_000_000

# The only record types the drop/decimate filters may touch. Both are a
# continuous stream where thinning costs nothing but latency. Every other type —
# StatMsg (open interest), InstrumentDefMsg (strikes), SymbolMappingMsg — is
# once-per-instrument-per-session data with no retry, and must always pass.
# Lower-cased to match the worker's own SDK-rename-proof comparison.
_THROTTLED_RTYPES = frozenset({"cmbp1msg", "trademsg"})


# --- logging -----------------------------------------------------------

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="[databento-sidecar] %(asctime)s %(levelname)s %(message)s",
    stream=sys.stderr,
)
log = logging.getLogger("databento-sidecar")


# --- state -------------------------------------------------------------

# All shared state lives behind one lock. The dedicated worker thread writes;
# the HTTP handler threads read. The SDK callback thread NEVER touches the
# lock — it only enqueues, which is essential to keep wire-side throughput
# decoupled from book-update cost.
_lock = threading.Lock()
_instruments: dict[int, dict[str, Any]] = {}
_book: dict[int, dict[str, Any]] = {}
# (ts_ns, size, price) — price added 2026-05-16 so the flow-alerts engine can
# render trade prints in Discord without a second round-trip. None means
# print arrived without pretty_price (rare; we just drop those rows downstream).
_trade_history: dict[int, deque[tuple[int, int, float | None]]] = defaultdict(deque)
_record_queue: queue.SimpleQueue = queue.SimpleQueue()
# Pre-filter passlist. Written by the worker when it classifies an instrument
# from its SymbolMappingMsg/InstrumentDefMsg (expiry beyond MAX_EXPIRY_DAYS,
# or strike outside the Node-pushed _strike_bounds for the underlying).
# Read lock-free by the SDK callback so it can drop matching records before
# they enter the queue. set.__contains__ is a single C-level hash lookup —
# atomic w.r.t. concurrent .add() in CPython, so no lock is needed.
_drop_instrument: set[int] = set()

# Per-instrument last-record arrival time (monotonic ns). Read+written in
# the SDK callback hot path under GIL atomic dict ops. Used for quote
# decimation — first record per iid passes, subsequent within
# QUOTE_MIN_INTERVAL_NS get dropped. Bounded in size because iids dropped
# via _drop_instrument never reach this dict (callback short-circuits earlier).
_last_record_ns: dict[int, int] = {}

# Strike-range bounds per underlying root (e.g., "SLV", "GLD", "USO", "IBIT").
# Pushed by the Node engine via POST /strike-bounds whenever it has a fresh
# ETF spot; sidecar uses bounds to classify far-OTM instruments into
# _drop_instrument so their NBBO chatter never enters the queue. None until
# the first push arrives — instruments aren't strike-filtered before then.
_strike_bounds: dict[str, tuple[float, float]] = {}
# rtype name → count. Tracks every distinct record class name the SDK
# delivers so we can see when (e.g.) Cmbp1Msg gets renamed by an SDK
# upgrade or when we're getting unexpected message types.
_type_counts: Counter = Counter()

# B7 (site handoff OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS_2026-12-09): quote + trade records per underlying per
# 15-minute ET bucket, kept 8 ET days, exposed on /health as `tick_counts_et`. Measurement only — does the feed
# already deliver GLD's 7:30–9:25 AM ET extended option session (and does IBIT stay silent outside 9:30–4:00)?
# Counted in the worker, after decimation: presence per bucket is the question, not raw volume.
try:
    from zoneinfo import ZoneInfo
    _ET = ZoneInfo("America/New_York")
except Exception:  # pragma: no cover - zoneinfo is stdlib on 3.9+
    _ET = None
_tick_counts_et: dict[str, dict[str, dict[str, list[int]]]] = {}
_TICK_DAYS_KEPT = 8


def _count_tick(instrument_id: int, kind: int) -> None:
    """kind 0 = quote, 1 = trade. Caller holds _lock."""
    if _ET is None:
        return
    underlying = (_instruments.get(instrument_id, {}).get("underlying") or "").upper().split(".", 1)[0]
    if not underlying:
        return
    from datetime import datetime
    now = datetime.now(_ET)
    day = now.strftime("%Y-%m-%d")
    bucket = f"{now.hour:02d}:{(now.minute // 15) * 15:02d}"
    per_day = _tick_counts_et.setdefault(day, {})
    cell = per_day.setdefault(underlying, {}).setdefault(bucket, [0, 0])
    cell[kind] += 1
    if len(_tick_counts_et) > _TICK_DAYS_KEPT:
        for old in sorted(_tick_counts_et)[: len(_tick_counts_et) - _TICK_DAYS_KEPT]:
            _tick_counts_et.pop(old, None)
# One-shot guard: log the first SymbolMappingMsg's full shape so we can
# pin down which attribute carries the raw OPRA symbol.
_logged_symmap_shape: bool = False
_counters = {
    "definitions": 0,
    "quotes": 0,
    "trades": 0,
    "stats": 0,
    "oi_updates": 0,
    "enqueued": 0,
    "processed": 0,
    "queue_depth_peak": 0,
    "callback_dropped": 0,
    "decimated": 0,
    "strike_filtered": 0,
    "last_tick_at_ns": 0,
    "last_error": None,
    "connected_at_ns": 0,
}

# DBN StatType code for daily open interest, per
# https://databento.com/docs/standards-and-conventions/common-fields-enums-types.
# Compare against the int rather than databento.StatType.OPEN_INTEREST so an
# SDK rename or import-path shuffle doesn't silently drop OI updates.
STAT_TYPE_OPEN_INTEREST = 9


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _ns_to_iso(ns: int) -> str | None:
    if not ns:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ns / 1_000_000_000))


def _evict_old_trades(history: deque[tuple[int, int, float | None]], cutoff_ns: int) -> None:
    while history and history[0][0] < cutoff_ns:
        history.popleft()


def _rolling_volume(instrument_id: int, now_ns: int) -> int | None:
    """Trade-volume sum in the rolling window. Returns None during the
    VOLUME_WARMUP_NS window after the sidecar first connected — the
    counter only reflects trades observed since process start, so it
    severely under-counts true 24h volume early in the sidecar's lifetime.
    Downstream Node-side filters use the null-passthrough branch in
    passesQualityFilters to skip the volume gate while the counter is
    warming up.
    """
    connected_ns = _counters.get("connected_at_ns") or 0
    if connected_ns and (now_ns - connected_ns) < VOLUME_WARMUP_NS:
        return None
    history = _trade_history.get(instrument_id)
    if not history:
        return 0
    _evict_old_trades(history, now_ns - VOLUME_WINDOW_NS)
    return sum(size for _, size, _price in history)


# --- record callback (hot path) ----------------------------------------


def on_record(record: Any) -> None:
    """SDK callback hot path. Enqueue and return — NO lock acquisition, NO
    heavy work. This is what lets the Databento Live client drain its socket
    fast enough that the gateway never declares us a slow client on high-vol
    days (OPEX, FOMC, etc).

    Pre-filters (cheapest first):
      1. instrument_id in _drop_instrument → drop (far-dated expiry OR
         strike outside Node-pushed bounds for the underlying)
      2. last record for this iid was <QUOTE_MIN_INTERVAL_NS ago → drop
         (per-instrument decimation; first record per iid always passes)

    set.__contains__ and dict.get/set are atomic in CPython (single C-level
    bytecode), safe to read+write concurrent with the worker without a lock.
    Counter increments may drop a few under contention — acceptable for
    observability-only counters.
    """
    iid = getattr(record, "instrument_id", None)
    if iid is None:
        # Records without an instrument id (system/error msgs) bypass both
        # filters and land in the worker for handling.
        _record_queue.put(record)
        return

    # ⛔ THE TWO FILTERS BELOW EXIST TO THROTTLE THE QUOTE FIREHOSE, AND THEY
    # USED TO BE RECORD-TYPE-BLIND. Everything carrying an instrument_id went
    # through them — including StatMsg, which is how OPEN INTEREST arrives, and
    # InstrumentDefMsg, which is how strikes arrive. Both are ONCE PER INSTRUMENT
    # PER SESSION: there is no retry, so a single drop loses that value for the
    # whole day.
    #
    # The damage was invisible and it was real. Dealer gamma weights every strike
    # by open interest, so an instrument whose OI print was dropped contributed
    # nothing; with enough of them the net summed to exactly 0 and the engine
    # published "NEUTRAL" — a fabricated reading, on four public tool pages,
    # bitcoin on 77 of 78 days. Measured on the live sidecar 2026-09-10:
    # stats=17,323 received, oi_updates=0, callback_dropped=1,416,953,
    # decimated=199,230.
    #
    # Whether a given OI print survived came down to whether a quote for the same
    # instrument happened to land within the preceding DATABENTO_DECIMATE_MS
    # (500 ms) — which is exactly the coin-flip that produced gamma working on
    # some sessions and not others.
    #
    # Quotes and trades are a stream and may be thinned. Nothing else may.
    if type(record).__name__.lower() not in _THROTTLED_RTYPES:
        _record_queue.put(record)
        return

    if iid in _drop_instrument:
        _counters["callback_dropped"] += 1
        return
    now_ns = time.monotonic_ns()
    last_ns = _last_record_ns.get(iid)
    if last_ns is not None and (now_ns - last_ns) < QUOTE_MIN_INTERVAL_NS:
        _counters["decimated"] += 1
        return
    _last_record_ns[iid] = now_ns
    _record_queue.put(record)


# --- worker (cold path) ------------------------------------------------


def _process_record(record: Any) -> None:
    """Apply one record to the in-memory book. Caller must hold _lock.

    Recognized types (databento-python ≥0.36):
      - InstrumentDefMsg → instrument metadata
      - Cmbp1Msg         → consolidated NBBO across the 18 OPRA venues
                           (OPRA's cmbp-1 schema; fields are flattened —
                           bid_px_00 / ask_px_00 etc., not nested in levels)
      - TradeMsg         → trade prints
      - SymbolMappingMsg → ignored (raw_symbol is already on the def)
      - SystemMsg        → server messages, log only
      - ErrorMsg         → server errors, log + surface in /health
    """
    rtype = type(record).__name__
    _type_counts[rtype] += 1
    # Normalize to handle SDK class-name variants between releases (e.g.
    # databento-python ≥0.40 ships CMBP1Msg with an upper-cased acronym
    # while older releases used Cmbp1Msg). Compare against the lowercased
    # name so a future rename of, say, "ErrorMsg" → "ERRORMsg" doesn't
    # silently swallow records again.
    rtype_norm = rtype.lower()

    if rtype_norm == "instrumentdefmsg":
        expiration = _format_expiration(record)
        strike = float(getattr(record, "pretty_strike_price", 0.0) or 0.0)
        underlying = getattr(record, "underlying", None)
        _instruments[record.instrument_id] = {
            "raw_symbol": getattr(record, "raw_symbol", None),
            "strike": strike,
            "expiration": expiration,
            "contract_type": _format_contract_type(record),
            "underlying": underlying,
        }
        _classify_instrument_drop(
            record.instrument_id,
            expiration,
            strike=strike,
            underlying=underlying,
        )
        _counters["definitions"] += 1
        _counters["last_tick_at_ns"] = time.time_ns()
        return

    if rtype_norm == "symbolmappingmsg":
        # databento-python ≥0.40 with `stype_in="parent"` delivers ALL the
        # contract metadata we need via SymbolMappingMsg + Cmbp1Msg and stops
        # emitting InstrumentDefMsg entirely. The raw OPRA symbol carries
        # strike/expiry/type in the OCC 21-char format:
        #   "GLD   260612C00416000"
        # Field name varies by SDK version — try the documented candidates in
        # order and log the actual record shape once on first arrival so we
        # can pin the right field name without another deploy.
        global _logged_symmap_shape
        if not _logged_symmap_shape:
            try:
                attrs = {k: getattr(record, k, None) for k in dir(record) if not k.startswith("_") and not callable(getattr(record, k, None))}
                log.info("first SymbolMappingMsg shape: %s", attrs)
            except Exception:  # noqa: BLE001
                log.exception("first SymbolMappingMsg introspection failed")
            _logged_symmap_shape = True

        # stype_out_symbol is the OPRA symbol (output of the symbology mapping).
        # stype_in_symbol is the parent we subscribed with ("SLV.OPT" / "GLD.OPT")
        # which is non-None and would short-circuit any `or` chain — must read
        # stype_out_symbol directly. Per Databento DBN SymbolMapping spec.
        raw = getattr(record, "stype_out_symbol", None)
        parsed = _parse_occ_symbol(raw) if raw else None
        if parsed:
            _instruments[record.instrument_id] = {
                "raw_symbol": raw,
                "strike": parsed["strike"],
                "expiration": parsed["expiration"],
                "contract_type": parsed["contract_type"],
                "underlying": parsed["underlying"],
            }
            _classify_instrument_drop(
                record.instrument_id,
                parsed["expiration"],
                strike=parsed["strike"],
                underlying=parsed["underlying"],
            )
            _counters["definitions"] += 1
            _counters["last_tick_at_ns"] = time.time_ns()
        return

    if rtype_norm == "cmbp1msg":
        bid_px = getattr(record, "pretty_bid_px_00", None)
        ask_px = getattr(record, "pretty_ask_px_00", None)
        bid_sz = getattr(record, "bid_sz_00", None)
        ask_sz = getattr(record, "ask_sz_00", None)
        slot = _book.setdefault(record.instrument_id, {})
        if bid_px is not None and bid_px == bid_px and bid_px > 0:
            slot["bid"] = float(bid_px)
        else:
            slot["bid"] = None
        if ask_px is not None and ask_px == ask_px and ask_px > 0:
            slot["ask"] = float(ask_px)
        else:
            slot["ask"] = None
        if bid_sz is not None:
            slot["bid_size"] = int(bid_sz)
        if ask_sz is not None:
            slot["ask_size"] = int(ask_sz)
        slot["ts_ns"] = record.ts_event
        _counters["quotes"] += 1
        _count_tick(record.instrument_id, 0)
        _counters["last_tick_at_ns"] = time.time_ns()
        return

    if rtype_norm == "trademsg":
        price = float(getattr(record, "pretty_price", 0.0) or 0.0)
        size = int(getattr(record, "size", 0) or 0)
        ts_ns = record.ts_event
        slot = _book.setdefault(record.instrument_id, {})
        if price > 0:
            slot["last"] = price
        history = _trade_history[record.instrument_id]
        history.append((ts_ns, size, price if price > 0 else None))
        _counters["trades"] += 1
        _count_tick(record.instrument_id, 1)
        _counters["last_tick_at_ns"] = time.time_ns()
        return

    if rtype_norm == "statmsg":
        # OPRA.PILLAR statistics: daily EOD prints. OPEN_INTEREST is the only
        # field the dealer-gamma compute needs (settlement/high/low are nice
        # to have but the engine doesn't use them today). One update per
        # instrument per session — values persist between updates.
        _counters["stats"] += 1
        _counters["last_tick_at_ns"] = time.time_ns()
        stat_type = getattr(record, "stat_type", None)
        if stat_type == STAT_TYPE_OPEN_INTEREST:
            quantity = getattr(record, "quantity", None)
            if quantity is not None and quantity >= 0:
                slot = _book.setdefault(record.instrument_id, {})
                slot["open_interest"] = int(quantity)
                _counters["oi_updates"] += 1
        return

    if rtype_norm == "errormsg":
        msg = getattr(record, "err", str(record))
        log.warning("server error: %s", msg)
        _counters["last_error"] = str(msg)[:240]
        return

    if rtype_norm == "systemmsg":
        log.info("system: %s", getattr(record, "msg", ""))
        return


def _run_worker() -> None:
    """Drain the record queue and apply records to the book.

    Batches up to QUEUE_BATCH records per lock acquisition to amortize the
    lock-acquire/release cost across many quotes. On an empty queue, sleeps
    briefly so the worker doesn't burn CPU spinning during off-hours.
    """
    while True:
        # Block on the first record so we don't busy-spin when idle.
        try:
            first = _record_queue.get(timeout=1.0)
        except queue.Empty:
            continue

        batch: list[Any] = [first]
        # Drain everything currently available, up to QUEUE_BATCH.
        while len(batch) < QUEUE_BATCH:
            try:
                batch.append(_record_queue.get_nowait())
            except queue.Empty:
                break

        with _lock:
            for record in batch:
                try:
                    _process_record(record)
                except Exception:  # noqa: BLE001
                    log.exception(
                        "process_record failed for type=%s",
                        type(record).__name__,
                    )
            _counters["processed"] += len(batch)
            depth = _record_queue.qsize()
            if depth > _counters["queue_depth_peak"]:
                _counters["queue_depth_peak"] = depth


def _days_to_expiry(expiry_iso: str | None, now_ns: int | None = None) -> int | None:
    """Days from now to YYYY-MM-DD expiry. Returns None on malformed input.
    Negative when already expired — caller should drop those instruments.
    """
    if not expiry_iso or len(expiry_iso) < 10:
        return None
    try:
        yy, mm, dd = int(expiry_iso[0:4]), int(expiry_iso[5:7]), int(expiry_iso[8:10])
    except ValueError:
        return None
    # struct_time month/day are 1-indexed; use a tuple → epoch conversion that
    # doesn't pull in datetime/timezone overhead at hot-path scale.
    try:
        exp_epoch = time.mktime((yy, mm, dd, 0, 0, 0, 0, 0, 0))
    except (OverflowError, ValueError):
        return None
    now_s = (now_ns or time.time_ns()) / 1_000_000_000
    return int((exp_epoch - now_s) / 86400)


def _classify_instrument_drop(
    instrument_id: int,
    expiry_iso: str | None,
    strike: float | None = None,
    underlying: str | None = None,
) -> None:
    """Decide whether to drop quotes for this instrument. Called from the
    worker when an InstrumentDefMsg or SymbolMappingMsg lands.

    Two filters:
      1. Expiry: anything more than MAX_EXPIRY_DAYS out (or already expired,
         or with unparseable expiry) is dropped.
      2. Strike: if Node has pushed bounds for this underlying via
         POST /strike-bounds, drop instruments whose strike falls outside
         [lo, hi]. Bounds are typically 70%–130% of current ETF spot.

    Subsequent Cmbp1Msg / TradeMsg records for a dropped id are short-
    circuited at the SDK callback (single atomic set lookup).
    """
    days = _days_to_expiry(expiry_iso)
    if days is None or days < 0 or days > _max_expiry_days(underlying):
        _drop_instrument.add(instrument_id)
        return
    if strike is None or strike <= 0 or not underlying:
        return
    bounds = _strike_bounds.get(underlying.upper())
    if bounds is None:
        return
    lo, hi = bounds
    if strike < lo or strike > hi:
        _drop_instrument.add(instrument_id)


def _reclassify_for_bounds(updated_underlyings: set[str]) -> None:
    """Walk known instruments and recompute their drop status for
    underlyings whose strike bounds just changed. Caller must hold _lock.

    Adds far-OTM instruments to _drop_instrument and removes previously-
    dropped instruments whose strikes are now in range AND whose expiry
    still qualifies. _last_record_ns entries for newly-dropped iids are
    left in place — they're tiny and don't affect correctness, and they
    get cleaned up implicitly the next time the dict gets pruned.
    """
    added = 0
    removed = 0
    for iid, meta in _instruments.items():
        underlying = (meta.get("underlying") or "").upper()
        if underlying not in updated_underlyings:
            continue
        strike = meta.get("strike")
        if strike is None or strike <= 0:
            continue
        bounds = _strike_bounds.get(underlying)
        if bounds is None:
            continue
        lo, hi = bounds
        out_of_range = strike < lo or strike > hi
        in_drop = iid in _drop_instrument
        if out_of_range and not in_drop:
            _drop_instrument.add(iid)
            added += 1
        elif not out_of_range and in_drop:
            # Only un-drop if the instrument was dropped for strike, not
            # expiry. Check expiry independently before re-admitting.
            days = _days_to_expiry(meta.get("expiration"))
            if days is not None and 0 <= days <= _max_expiry_days(underlying):
                _drop_instrument.discard(iid)
                removed += 1
    if added or removed:
        log.info(
            "strike-bounds reclassify: added=%d removed=%d bounds=%s",
            added,
            removed,
            {k: _strike_bounds[k] for k in updated_underlyings if k in _strike_bounds},
        )


def _parse_occ_symbol(symbol: str) -> dict[str, Any] | None:
    """Parse an OPRA OCC 21-char option symbol like 'GLD   260612C00416000'
    into its components. Returns None on any malformed input — the caller is
    expected to skip the record rather than raise.

    Layout:
      [0..6)  underlying (right-padded with spaces, e.g. 'GLD   ' or 'SPY   ')
      [6..12) YYMMDD expiry (e.g. '260612' → 2026-06-12). 2-digit year is
              assumed 20YY (OCC standard; covers contracts out to 2099).
      [12]    'C' (call) or 'P' (put)
      [13..21) 8-digit strike × 1000 (e.g. '00416000' → $416.000)
    """
    if not symbol or len(symbol) < 21:
        return None
    s = symbol if len(symbol) == 21 else symbol.ljust(21)
    try:
        underlying = s[0:6].strip()
        yy = int(s[6:8])
        mm = int(s[8:10])
        dd = int(s[10:12])
        cp = s[12]
        strike_raw = int(s[13:21])
    except (ValueError, IndexError):
        return None
    if not underlying or cp not in ("C", "P") or mm < 1 or mm > 12 or dd < 1 or dd > 31:
        return None
    return {
        "underlying": underlying,
        "expiration": f"20{yy:02d}-{mm:02d}-{dd:02d}",
        "contract_type": "call" if cp == "C" else "put",
        "strike": strike_raw / 1000.0,
    }


def _format_expiration(record: Any) -> str | None:
    # OPRA definition records use ns-epoch for expiration; SDK exposes
    # pretty_expiration as a datetime. Fall back to integer date if not present.
    pe = getattr(record, "pretty_expiration", None)
    if pe is not None:
        try:
            return pe.strftime("%Y-%m-%d")
        except Exception:  # noqa: BLE001
            pass
    raw = getattr(record, "expiration", None)
    if raw and isinstance(raw, int) and raw > 19000000:
        s = str(raw)
        if len(s) == 8:
            return f"{s[0:4]}-{s[4:6]}-{s[6:8]}"
    return None


def _format_contract_type(record: Any) -> str | None:
    # OPRA Definition: instrument_class char 'C' for call, 'P' for put.
    cls = getattr(record, "instrument_class", None)
    if cls in ("C", b"C", "c"):
        return "call"
    if cls in ("P", b"P", "p"):
        return "put"
    return None


# --- HTTP server -------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: A003
        # Default BaseHTTPRequestHandler logs to stderr per request. Mute to
        # match the Node engine's quieter logs; counters are observable via
        # GET /health.
        return

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            with _lock:
                payload = {
                    "ok": _counters["connected_at_ns"] > 0,
                    "connected_at": _ns_to_iso(_counters["connected_at_ns"]),
                    "last_tick_at": _ns_to_iso(_counters["last_tick_at_ns"]),
                    "instruments": len(_instruments),
                    "contracts_with_quotes": len(_book),
                    "definitions": _counters["definitions"],
                    "quotes": _counters["quotes"],
                    "trades": _counters["trades"],
                    "stats": _counters["stats"],
                    "oi_updates": _counters["oi_updates"],
                    "processed": _counters["processed"],
                    "queue_depth": _record_queue.qsize(),
                    "queue_depth_peak": _counters["queue_depth_peak"],
                    "callback_dropped": _counters["callback_dropped"],
                    "decimated": _counters["decimated"],
                    "decimate_ms": QUOTE_MIN_INTERVAL_NS // 1_000_000,
                    "drop_filter_size": len(_drop_instrument),
                    "tracked_iids": len(_last_record_ns),
                    "max_expiry_days": MAX_EXPIRY_DAYS,
                    "max_expiry_days_by_symbol": MAX_EXPIRY_DAYS_BY_SYMBOL,
                    "strike_bounds": {k: list(v) for k, v in _strike_bounds.items()},
                    "last_error": _counters["last_error"],
                    # B7: {et_date: {underlying: {"HH:MM" 15-min bucket: [quotes, trades]}}}, last 8 ET days.
                    # Copied under the lock: the payload is serialized after it is released.
                    "tick_counts_et": json.loads(json.dumps(_tick_counts_et)),
                    "now": _now_iso(),
                }
            self._send_json(200, payload)
            return

        if self.path.startswith("/chain/"):
            underlying = self.path[len("/chain/"):].split("?", 1)[0].upper()
            payload = build_chain_response(underlying)
            self._send_json(200, payload)
            return

        # /trades/recent/<underlying>?since_ms=<unix-ms>
        # Returns trade prints since the cutoff with resolved (strike, expiry,
        # right) metadata. Consumed by the flow-alerts engine. since_ms defaults
        # to now - 15min; max look-back is the 24h VOLUME_WINDOW so heavily
        # backlogged consumers get truncated rather than scanning beyond the
        # eviction window.
        if self.path.startswith("/trades/recent/"):
            path_no_q, _, qs = self.path.partition("?")
            underlying = path_no_q[len("/trades/recent/"):].upper()
            since_ms = None
            for kv in qs.split("&"):
                if kv.startswith("since_ms="):
                    try:
                        since_ms = int(kv.split("=", 1)[1])
                    except ValueError:
                        since_ms = None
            if since_ms is None:
                since_ms = int(time.time() * 1000) - 15 * 60 * 1000
            payload = build_recent_trades_response(underlying, since_ms)
            self._send_json(200, payload)
            return

        self._send_json(404, {"error": "not_found", "path": self.path})

    def do_POST(self):  # noqa: N802
        # POST /strike-bounds — Node engine pushes {underlying: [lo, hi]}
        # whenever it has a fresh ETF spot. Sidecar then drops far-OTM
        # instruments at the SDK callback layer, dramatically cutting
        # OPRA firehose load. Bounds are typically 70%–130% of spot.
        if self.path == "/strike-bounds":
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0 or length > 4096:
                self._send_json(400, {"error": "invalid_content_length"})
                return
            try:
                body = self.rfile.read(length).decode("utf-8")
                data = json.loads(body)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
                self._send_json(400, {"error": "invalid_json"})
                return
            if not isinstance(data, dict):
                self._send_json(400, {"error": "expected_object"})
                return
            updates: dict[str, tuple[float, float]] = {}
            for raw_underlying, raw_bounds in data.items():
                if not isinstance(raw_underlying, str):
                    continue
                if not isinstance(raw_bounds, (list, tuple)) or len(raw_bounds) != 2:
                    continue
                try:
                    lo = float(raw_bounds[0])
                    hi = float(raw_bounds[1])
                except (TypeError, ValueError):
                    continue
                if not (lo > 0 and hi > lo):
                    continue
                updates[raw_underlying.upper()] = (lo, hi)
            if not updates:
                self._send_json(400, {"error": "no_valid_bounds"})
                return
            with _lock:
                _strike_bounds.update(updates)
                _reclassify_for_bounds(set(updates.keys()))
                snapshot = {k: list(v) for k, v in _strike_bounds.items()}
                drop_size = len(_drop_instrument)
            self._send_json(200, {"ok": True, "bounds": snapshot, "drop_filter_size": drop_size})
            return
        self._send_json(404, {"error": "not_found", "path": self.path})


def build_chain_response(underlying: str) -> dict[str, Any]:
    """Compose the JSON chain Node consumes.

    Filters: instrument's underlying matches the requested symbol (Databento's
    DEFINITION carries `underlying` which is the parent OPRA root, e.g. 'SLV').
    """
    now_ns = time.time_ns()
    contracts: list[dict[str, Any]] = []
    with _lock:
        for iid, meta in _instruments.items():
            if meta.get("underlying") != underlying and meta.get("underlying") != underlying.split(".", 1)[0]:
                continue
            quote = _book.get(iid) or {}
            volume24h = _rolling_volume(iid, now_ns)
            contracts.append({
                "instrument_id": iid,
                "raw_symbol": meta.get("raw_symbol"),
                "contract_type": meta.get("contract_type"),
                "strike": meta.get("strike"),
                "expiration": meta.get("expiration"),
                "bid": quote.get("bid"),
                "ask": quote.get("ask"),
                "bid_size": quote.get("bid_size"),
                "ask_size": quote.get("ask_size"),
                "last": quote.get("last"),
                "volume_24h": volume24h,
                # OPRA OI flows in via the daily statistics schema (StatMsg
                # with stat_type=OPEN_INTEREST). Persists between updates;
                # None until the first session's EOD print lands.
                "open_interest": quote.get("open_interest"),
                "ts": _ns_to_iso(quote.get("ts_ns")),
            })
    return {
        "fetched_at": _now_iso(),
        "underlying": underlying,
        "contract_count": len(contracts),
        "contracts": contracts,
    }


def build_recent_trades_response(underlying: str, since_ms: int) -> dict[str, Any]:
    """Trade prints since `since_ms` (unix-ms) for instruments under `underlying`.

    Consumed by the Node flow-alerts engine. Each row is a single print
    (ts_ms, size, price) joined with the instrument's strike/expiry/right so
    Discord embeds can render without a second lookup. Trades older than the
    24h VOLUME_WINDOW have already been evicted from `_trade_history`, so
    queries beyond that window return nothing — by design.
    """
    cutoff_ns = since_ms * 1_000_000
    trades: list[dict[str, Any]] = []
    with _lock:
        for iid, history in _trade_history.items():
            meta = _instruments.get(iid)
            if not meta:
                continue
            if meta.get("underlying") != underlying and meta.get("underlying") != underlying.split(".", 1)[0]:
                continue
            for ts_ns, size, price in history:
                if ts_ns < cutoff_ns:
                    continue
                trades.append({
                    "instrument_id": iid,
                    "raw_symbol": meta.get("raw_symbol"),
                    "contract_type": meta.get("contract_type"),
                    "strike": meta.get("strike"),
                    "expiration": meta.get("expiration"),
                    "ts_ms": ts_ns // 1_000_000,
                    "size": size,
                    "price": price,
                })
    trades.sort(key=lambda t: t["ts_ms"])
    return {
        "fetched_at": _now_iso(),
        "underlying": underlying,
        "since_ms": since_ms,
        "trade_count": len(trades),
        "trades": trades,
    }


# --- main --------------------------------------------------------------


def run_http_server() -> None:
    server = ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), Handler)
    log.info("http listening on %s:%s", LISTEN_HOST, LISTEN_PORT)
    server.serve_forever()


def run_live_client() -> None:
    api_key = os.environ.get("DATABENTO_API_KEY")
    if not api_key:
        # Idle. Don't crash — supervisor would loop us forever and the
        # HTTP /health endpoint must stay reachable so the Node engine can
        # see this state in its own observability snapshot. Block here so
        # the daemon HTTP thread stays alive; operator sets the secret and
        # we come back via the next `fly deploy` or machine restart.
        log.error("DATABENTO_API_KEY not set — sidecar idle, /health still serving")
        with _lock:
            _counters["last_error"] = "DATABENTO_API_KEY not set"
        while True:
            time.sleep(3600)
    client = db.Live(
        key=api_key,
        reconnect_policy=getattr(db, "ReconnectPolicy", None) and db.ReconnectPolicy.RECONNECT or "reconnect",
    )

    # OPRA.PILLAR doesn't carry mbp-1 (that's the per-venue equity schema).
    # cmbp-1 is the consolidated NBBO across all 18 options venues, which is
    # what we actually want for mid-quote pricing. tcbbo is the lower-volume
    # trade-time variant; cmbp-1 is the workhorse.
    #
    # statistics: daily EOD prints (open_interest, settlement, session high/low).
    # Required for dealer-gamma compute, which weights each strike's gamma by
    # OI. Without this the gamma engine reports strikesContributing=0 because
    # the cmbp-1 + trades schemas don't carry OI at all.
    for schema in ("definition", "cmbp-1", "trades", "statistics"):
        client.subscribe(
            dataset=DATASET,
            schema=schema,
            stype_in="parent",
            symbols=SYMBOLS,
        )

    client.add_callback(on_record)
    client.start()

    with _lock:
        _counters["connected_at_ns"] = time.time_ns()
    log.info("live client started dataset=%s schemas=def,mbp-1,trades symbols=%s", DATASET, SYMBOLS)

    # Block forever — SDK runs its own thread; this thread just keeps the
    # process alive alongside the HTTP server thread.
    client.block_for_close()


def _run_heartbeat() -> None:
    """Periodic counter snapshot to stdout so fly logs surface quote flow
    without needing an SSH into the machine. Every 15s, prints:
      heartbeat defs=N quotes=N trades=N processed=N queue_depth=N peak=N
    """
    while True:
        time.sleep(15)
        with _lock:
            type_breakdown = ", ".join(f"{k}={v}" for k, v in _type_counts.most_common(10))
            log.info(
                "heartbeat defs=%d quotes=%d trades=%d stats=%d oi=%d processed=%d "
                "queue_depth=%d peak=%d cb_dropped=%d decimated=%d drop_filter=%d "
                "tracked_iids=%d types=[%s] last_err=%s",
                _counters["definitions"],
                _counters["quotes"],
                _counters["trades"],
                _counters["stats"],
                _counters["oi_updates"],
                _counters["processed"],
                _record_queue.qsize(),
                _counters["queue_depth_peak"],
                _counters["callback_dropped"],
                _counters["decimated"],
                len(_drop_instrument),
                len(_last_record_ns),
                type_breakdown,
                (_counters["last_error"] or "none")[:120],
            )


def main() -> int:
    http_thread = threading.Thread(target=run_http_server, name="http", daemon=True)
    http_thread.start()
    worker_thread = threading.Thread(target=_run_worker, name="record-worker", daemon=True)
    worker_thread.start()
    heartbeat_thread = threading.Thread(target=_run_heartbeat, name="heartbeat", daemon=True)
    heartbeat_thread.start()
    try:
        run_live_client()
    except KeyboardInterrupt:
        return 0
    except Exception:  # noqa: BLE001
        log.exception("live client crashed")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
