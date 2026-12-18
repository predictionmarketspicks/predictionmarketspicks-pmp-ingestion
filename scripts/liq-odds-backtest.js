#!/usr/bin/env node
// Liquidation-odds calibration backtest (site handoff PERP_LIQUIDATION_ODDS_2026-12-18, U2).
//
//   sample  — ON FLY (needs DATABENTO_API_KEY; the plan's 12-month CBBO-1m history bills $0, proven 2026-12-18
//             on the portal's Data usage page). One 1-minute CBBO slice per session hour (10:00–15:00 ET) per
//             parent per NYSE trading day. Each slice is rebuilt into the chain EXACTLY as the live engine sees
//             it (same expiry caps, strike bands, parity spot, IV solver, delta/quality filters), then priced
//             with the live liq-odds math for every side × leverage × horizon cell.
//             ⛔ Output is DERIVED ONLY: {parent, ts, cells:[side, lev, horizon, barrier, p_touch, extrapolated]}.
//             No quote, strike, IV or spot is written anywhere (OPRA line, CLAUDE.md).
//   grade   — LOCAL. Touch outcomes from Yahoo hourly high/low (BTC 24/7, gold/silver futures ~23 h, ETFs
//             session hours), plus the 20-day realized-vol baseline priced through the same touch formula.
//   fit     — LOCAL. Per asset class: isotonic vs Platt on months 1–9, scored on months 10–12; per-parent gate
//             (OOS Brier ≤ realized-vol baseline AND max |pred − realized| ≤ 5 pp in every bucket with n ≥ 100).
//
// Usage:
//   node scripts/liq-odds-backtest.js sample --out /tmp/liq-samples.jsonl [--from 2025-12-18 --to 2026-12-17]
//        [--parents IBIT,GLD,SLV,SPY,QQQ,IWM] [--concurrency 3]
//   node scripts/liq-odds-backtest.js grade  --in liq-samples.jsonl --out liq-graded.jsonl
//   node scripts/liq-odds-backtest.js fit    --in liq-graded.jsonl --out liq-fit.json
import fs from 'node:fs';
import readline from 'node:readline';
import { __test__ as db } from '../src/feeds/databento.js';
import { passesDeltaFilter, passesQualityFilters } from '../src/feeds/massive.js';
import { buildSmiles, sigmaForHorizon, touchProbability, atmSane } from '../src/engine/liq-odds.js';
import { etParts, isSessionOpen } from '../src/engine/market-calendar.js';
import { normCdf } from '../src/engine/options.js';

// ---------------------------------------------------------------- grid ----
// Max leverage at $1k notional and the IM multiplier, read from Kalshi's margin API 2026-12-18
// (GET /margin/markets leverage tables; /margin/risk_parameters initial_margin_multiplier = 1.3 for all six).
// Maintenance rate = MM_CALIBRATION (1.15) / (maxLev × IM), as lib/perps/math.ts maintenanceRate.
export const ASSETS = {
  IBIT: { asset: 'btc', klass: 'crypto', maxLev: 4.91, yahoo: 'BTC-USD', maxExpiryDays: 10, strikeFrac: [0.7, 1.3], annual: 365 },
  GLD: { asset: 'gold', klass: 'metals', maxLev: 15.92, yahoo: 'GC=F', maxExpiryDays: 10, strikeFrac: [0.7, 1.3], annual: 365 },
  SLV: { asset: 'silver', klass: 'metals', maxLev: 7.32, yahoo: 'SI=F', maxExpiryDays: 10, strikeFrac: [0.7, 1.3], annual: 365 },
  SPY: { asset: 'us-500', klass: 'index', maxLev: 14.86, yahoo: 'SPY', maxExpiryDays: 35, strikeFrac: [0.75, 1.25], annual: 252 },
  QQQ: { asset: 'us-tech-100', klass: 'index', maxLev: 11.56, yahoo: 'QQQ', maxExpiryDays: 35, strikeFrac: [0.75, 1.25], annual: 252 },
  IWM: { asset: 'us-2000', klass: 'index', maxLev: 10.25, yahoo: 'IWM', maxExpiryDays: 35, strikeFrac: [0.75, 1.25], annual: 252 },
};
const MM_CALIBRATION = 1.15;
const IM_MULTIPLIER = 1.3;
export const HORIZONS = { '24h': 86_400, '3d': 3 * 86_400, '7d': 7 * 86_400, '30d': 30 * 86_400 };
const SAMPLE_HOURS_ET = [10, 11, 12, 13, 14, 15];

export function leverages(maxLev) {
  return [...[2, 3, 5, 10].filter((l) => l < maxLev), maxLev];
}

/** Signed log distance from entry to the estimated liquidation price (lib/perps/math.ts liquidationPrice). */
export function barrierPct(side, lev, maxLev) {
  const mmr = MM_CALIBRATION / (maxLev * IM_MULTIPLIER);
  const ratio = side === 'long' ? (1 - 1 / lev) / (1 - mmr) : (1 + 1 / lev) / (1 + mmr);
  return Math.log(ratio);
}

// ------------------------------------------------------------- calendar ---
// The shared NYSE files start at 2026-01-01; the last two weeks of 2025 need their own two exceptions.
const EXTRA_HOLIDAYS = new Set(['2025-12-25']);
const EXTRA_EARLY_CLOSE_MIN = new Map([['2025-12-24', 13 * 60]]);

function utcOfEt(isoDate, minuteOfDay) {
  const [y, mo, d] = isoDate.split('-').map(Number);
  for (const off of [5, 4]) {
    const t = new Date(Date.UTC(y, mo - 1, d, Math.floor(minuteOfDay / 60) + off, minuteOfDay % 60));
    const p = etParts(t);
    if (p.date === isoDate && p.minuteOfDay === minuteOfDay) return t;
  }
  return null;
}

export function sampleTimes(fromIso, toIso) {
  const out = [];
  for (let t = Date.parse(`${fromIso}T12:00:00Z`); t <= Date.parse(`${toIso}T12:00:00Z`); t += 86_400_000) {
    const iso = new Date(t).toISOString().slice(0, 10);
    if (EXTRA_HOLIDAYS.has(iso)) continue;
    for (const h of SAMPLE_HOURS_ET) {
      const at = utcOfEt(iso, h * 60);
      if (!at) continue;
      if (iso < '2026-01-01') {
        const { weekday } = etParts(at);
        if (weekday === 'Sat' || weekday === 'Sun') continue;
        if (h * 60 >= (EXTRA_EARLY_CLOSE_MIN.get(iso) ?? 16 * 60)) continue;
      } else if (!isSessionOpen(at)) {
        continue;
      }
      out.push(at);
    }
  }
  return out;
}

// --------------------------------------------------------------- sample ---
function parseOcc(sym) {
  // 'SPY   261218C00600000' — root[0..6) yymmdd C|P strike×1000
  if (!sym || sym.length < 21) return null;
  const s = sym.slice(-15);
  const yy = Number(s.slice(0, 2));
  const mm = s.slice(2, 4);
  const dd = s.slice(4, 6);
  const cp = s[6];
  const strike = Number(s.slice(7)) / 1000;
  if (!(strike > 0) || (cp !== 'C' && cp !== 'P')) return null;
  return { expiration: `20${String(yy).padStart(2, '0')}-${mm}-${dd}`, contract_type: cp === 'C' ? 'call' : 'put', strike };
}

function daysToExpiry(expiration, nowMs) {
  // Mirrors python _days_to_expiry on the Fly box (UTC local time): int((expiry midnight − now) / 1 day).
  return Math.trunc((Date.parse(`${expiration}T00:00:00Z`) - nowMs) / 86_400_000);
}

async function fetchSlice(parent, at, auth) {
  const p = new URLSearchParams({
    dataset: 'OPRA.PILLAR',
    symbols: `${parent}.OPT`,
    schema: 'cbbo-1m',
    stype_in: 'parent',
    start: at.toISOString(),
    end: new Date(at.getTime() + 60_000).toISOString(),
    encoding: 'csv',
    map_symbols: 'true',
    pretty_px: 'true',
  });
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`https://hist.databento.com/v0/timeseries.get_range?${p}`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(120_000),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`http ${res.status}`);
      if (!res.ok) return { error: `http ${res.status}: ${(await res.text()).slice(0, 160)}` };
      return { text: await res.text() };
    } catch (err) {
      if (attempt === 4) return { error: String(err?.message || err) };
      await new Promise((r) => setTimeout(r, 2_000 * attempt));
    }
  }
  return { error: 'unreachable' };
}

/** Rebuild one slice into the live engine's chain and price the grid. Returns derived cells only. */
export function priceSlice(parent, at, csvText) {
  const cfg = ASSETS[parent];
  const nowMs = at.getTime();
  const lines = csvText.split('\n');
  const head = lines[0].split(',');
  const iBid = head.indexOf('bid_px_00');
  const iAsk = head.indexOf('ask_px_00');
  const iSym = head.indexOf('symbol');
  if (iBid < 0 || iAsk < 0 || iSym < 0) return { ok: false, reason: 'csv_header' };
  const bySym = new Map();
  for (let i = 1; i < lines.length; i++) {
    const row = lines[i];
    if (!row) continue;
    const f = row.split(',');
    const sym = f[iSym];
    const occ = parseOcc(sym);
    if (!occ) continue;
    const days = daysToExpiry(occ.expiration, nowMs);
    if (days < 0 || days > cfg.maxExpiryDays) continue;
    const bid = Number(f[iBid]);
    const ask = Number(f[iAsk]);
    bySym.set(sym, { ...occ, raw_symbol: sym, bid: Number.isFinite(bid) ? bid : null, ask: Number.isFinite(ask) ? ask : null, last: null, volume_24h: null, open_interest: null });
  }
  const raw = [...bySym.values()];
  if (!raw.length) return { ok: false, reason: 'empty' };
  const spot = db.deriveEtfSpotByParity(raw, nowMs);
  if (!(spot > 0)) return { ok: false, reason: 'no_spot' };
  const [lo, hi] = [spot * cfg.strikeFrac[0], spot * cfg.strikeFrac[1]];
  const contracts = [];
  for (const c of raw) {
    if (c.strike < lo || c.strike > hi) continue;
    const n = db.normalizeAndSolve(c, spot, nowMs);
    if (n) contracts.push(n);
  }
  const chain = contracts.filter(passesDeltaFilter).filter(passesQualityFilters);
  if (!atmSane(chain, spot)) return { ok: false, reason: 'atm_quote' };
  const smiles = buildSmiles(chain, spot, nowMs);
  if (!smiles.length) return { ok: false, reason: 'no_smile' };
  const cells = [];
  for (const side of ['long', 'short']) {
    for (const lev of leverages(cfg.maxLev)) {
      const b = barrierPct(side, lev, cfg.maxLev);
      for (const [hk, hs] of Object.entries(HORIZONS)) {
        const T = hs / (365 * 86_400);
        const v = sigmaForHorizon(smiles, b, T);
        const p = v ? touchProbability(b, v.sigma, T) : null;
        if (p == null) continue;
        cells.push([side, Number(lev.toFixed(2)), hk, Number(b.toFixed(6)), Number(p.toPrecision(6)), v.extrapolated ? 1 : 0]);
      }
    }
  }
  return { ok: true, cells };
}

async function runSample(args) {
  const key = process.env.DATABENTO_API_KEY;
  if (!key) throw new Error('DATABENTO_API_KEY not set (run on the Fly machine)');
  const auth = `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
  const out = args.out || '/tmp/liq-samples.jsonl';
  const parents = (args.parents || Object.keys(ASSETS).join(',')).split(',');
  const times = sampleTimes(args.from || '2025-12-18', args.to || '2026-12-17');
  const done = new Set();
  if (fs.existsSync(out)) {
    for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const j = JSON.parse(line);
        done.add(`${j.u}|${j.t}`);
      } catch {
        /* partial last line from a killed run */
      }
    }
  }
  const tasks = [];
  for (const at of times) for (const u of parents) if (!done.has(`${u}|${at.toISOString()}`)) tasks.push([u, at]);
  console.log(`[liq-backtest] ${tasks.length} slices to pull (${done.size} already done) → ${out}`);
  const fh = fs.openSync(out, 'a');
  let n = 0;
  let failed = 0;
  const t0 = Date.now();
  async function worker() {
    while (tasks.length) {
      const [u, at] = tasks.shift();
      const r = await fetchSlice(u, at, auth);
      const rec = { u, t: at.toISOString() };
      if (r.error) {
        failed++;
        Object.assign(rec, { ok: false, reason: r.error.slice(0, 120) });
      } else {
        Object.assign(rec, priceSlice(u, at, r.text));
      }
      fs.writeSync(fh, `${JSON.stringify(rec)}\n`);
      n++;
      if (n % 100 === 0) {
        const rate = n / ((Date.now() - t0) / 1000);
        console.log(`[liq-backtest] ${n} done, ${failed} fetch errors, ${tasks.length} left, ~${Math.round(tasks.length / rate / 60)} min`);
      }
    }
  }
  await Promise.all(Array.from({ length: Number(args.concurrency || 3) }, worker));
  fs.closeSync(fh);
  console.log(`[liq-backtest] sample finished: ${n} slices, ${failed} fetch errors`);
}

// ---------------------------------------------------------------- grade ---
async function yahooHourly(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1h&range=2y`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`yahoo ${symbol} ${res.status}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.high[i] == null || q.low[i] == null || q.close[i] == null) continue;
    bars.push({ t: r.timestamp[i] * 1000, h: q.high[i], l: q.low[i], c: q.close[i] });
  }
  return bars;
}

function lastBarAtOrBefore(bars, t) {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t <= t) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans;
}

/** 20-day realized vol from daily closes (last hourly close of each UTC day) before t, annualized. */
function realizedVol(bars, t, annual) {
  const closes = new Map();
  for (const b of bars) if (b.t < t) closes.set(new Date(b.t).toISOString().slice(0, 10), b.c);
  const arr = [...closes.values()].slice(-21);
  if (arr.length < 21) return null;
  const rets = [];
  for (let i = 1; i < arr.length; i++) rets.push(Math.log(arr[i] / arr[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v * annual);
}

async function runGrade(args) {
  const bars = {};
  for (const [u, cfg] of Object.entries(ASSETS)) bars[u] = await yahooHourly(cfg.yahoo);
  const lastBarT = Object.fromEntries(Object.entries(bars).map(([u, b]) => [u, b[b.length - 1].t]));
  const rvCache = new Map();
  const out = fs.createWriteStream(args.out || 'liq-graded.jsonl');
  const rl = readline.createInterface({ input: fs.createReadStream(args.in) });
  let rows = 0;
  let skipped = 0;
  for await (const line of rl) {
    if (!line) continue;
    const s = JSON.parse(line);
    if (!s.ok) continue;
    const t = Date.parse(s.t);
    const b = bars[s.u];
    const i0 = lastBarAtOrBefore(b, t);
    if (i0 < 0) continue;
    const entry = b[i0].c;
    const day = s.t.slice(0, 10);
    const rk = `${s.u}|${day}`;
    if (!rvCache.has(rk)) rvCache.set(rk, realizedVol(b, t, ASSETS[s.u].annual));
    const rv = rvCache.get(rk);
    for (const [side, lev, hk, bp, p, x] of s.cells) {
      const end = t + HORIZONS[hk] * 1000;
      if (end > lastBarT[s.u]) {
        skipped++;
        continue; // horizon not over yet — ungradeable
      }
      const barrier = entry * Math.exp(bp);
      let touched = 0;
      for (let i = i0 + 1; i < b.length && b[i].t < end; i++) {
        if (side === 'long' ? b[i].l <= barrier : b[i].h >= barrier) {
          touched = 1;
          break;
        }
      }
      const T = HORIZONS[hk] / (365 * 86_400);
      const p_rv = rv ? Math.min(1, 2 * normCdf(-Math.abs(bp) / (rv * Math.sqrt(T)))) : null;
      out.write(`${JSON.stringify({ u: s.u, t: s.t, side, lev, h: hk, p, x, p_rv, y: touched })}\n`);
      rows++;
    }
  }
  out.end();
  console.log(`[liq-backtest] graded ${rows} cells (${skipped} skipped: horizon not yet over)`);
}

// ------------------------------------------------------------------ fit ---
export function brier(ps, ys) {
  let s = 0;
  for (let i = 0; i < ps.length; i++) s += (ps[i] - ys[i]) ** 2;
  return ps.length ? s / ps.length : null;
}

/**
 * Pool-adjacent-violators isotonic fit → a compact piecewise-linear {x, y}. Ties are aggregated first (predictions
 * rounded to 1e-4, weighted), and only the points where the curve changes are kept, so the map stays a few hundred
 * points even with millions of rows (most of them at ~0).
 */
export function fitIsotonic(ps, ys) {
  const agg = new Map();
  for (let i = 0; i < ps.length; i++) {
    const k = Math.round(ps[i] * 1e4) / 1e4;
    const a = agg.get(k) || { sy: 0, n: 0 };
    a.sy += ys[i];
    a.n += 1;
    agg.set(k, a);
  }
  const pts = [...agg.entries()].sort((a, b) => a[0] - b[0]);
  const blocks = [];
  for (const [x, a] of pts) {
    blocks.push({ sx: x * a.n, sy: a.sy, n: a.n, lo: x, hi: x });
    while (blocks.length > 1 && blocks[blocks.length - 2].sy / blocks[blocks.length - 2].n > blocks[blocks.length - 1].sy / blocks[blocks.length - 1].n) {
      const b = blocks.pop();
      const p = blocks[blocks.length - 1];
      p.sx += b.sx;
      p.sy += b.sy;
      p.n += b.n;
      p.hi = b.hi;
    }
  }
  // Each block is flat on [lo, hi]; emit both ends so interpolation between blocks is linear, then drop repeats.
  const x = [];
  const y = [];
  for (const b of blocks) {
    const v = Number((b.sy / b.n).toFixed(6));
    for (const xx of b.lo === b.hi ? [b.lo] : [b.lo, b.hi]) {
      if (x.length && xx === x[x.length - 1]) continue;
      x.push(xx);
      y.push(v);
    }
  }
  // Keep only change points (and the two ends) of runs with equal y.
  const kx = [];
  const ky = [];
  for (let i = 0; i < x.length; i++) {
    const keep = i === 0 || i === x.length - 1 || y[i] !== y[i - 1] || y[i] !== y[i + 1];
    if (keep) {
      kx.push(x[i]);
      ky.push(y[i]);
    }
  }
  return { x: kx, y: ky };
}

export function applyIso(m, p) {
  if (p <= m.x[0]) return m.y[0];
  for (let i = 1; i < m.x.length; i++) {
    if (p <= m.x[i]) {
      const w = (p - m.x[i - 1]) / (m.x[i] - m.x[i - 1] || 1);
      return m.y[i - 1] + w * (m.y[i] - m.y[i - 1]);
    }
  }
  return m.y[m.y.length - 1];
}

const logit = (p) => {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(q / (1 - q));
};

/** Platt: y ~ σ(a·logit(p) + b), Newton–Raphson on the log loss. */
export function fitPlatt(ps, ys) {
  let a = 1;
  let b = 0;
  const xs = ps.map(logit);
  for (let it = 0; it < 50; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < xs.length; i++) {
      const q = 1 / (1 + Math.exp(-(a * xs[i] + b)));
      const r = q - ys[i];
      const w = q * (1 - q);
      g0 += r * xs[i];
      g1 += r;
      h00 += w * xs[i] * xs[i];
      h01 += w * xs[i];
      h11 += w;
    }
    const det = h00 * h11 - h01 * h01;
    if (!(Math.abs(det) > 1e-12)) break;
    const da = (h11 * g0 - h01 * g1) / det;
    const dbb = (h00 * g1 - h01 * g0) / det;
    a -= da;
    b -= dbb;
    if (Math.abs(da) + Math.abs(dbb) < 1e-9) break;
  }
  return { a, b };
}

export const applyPlatt = (m, p) => 1 / (1 + Math.exp(-(m.a * logit(p) + m.b)));

/** Decile buckets by prediction; max |mean pred − hit rate| in pp over buckets with n ≥ minN. */
export function reliability(ps, ys, minN = 100) {
  const idx = ps.map((p, i) => i).sort((a, b) => ps[a] - ps[b]);
  const k = 10;
  const rows = [];
  for (let j = 0; j < k; j++) {
    const sl = idx.slice(Math.floor((j * idx.length) / k), Math.floor(((j + 1) * idx.length) / k));
    if (!sl.length) continue;
    const mp = sl.reduce((s, i) => s + ps[i], 0) / sl.length;
    const hr = sl.reduce((s, i) => s + ys[i], 0) / sl.length;
    rows.push({ n: sl.length, pred: mp, realized: hr, gap_pp: Math.abs(mp - hr) * 100 });
  }
  const gated = rows.filter((r) => r.n >= minN);
  return { rows, max_gap_pp: gated.length ? Math.max(...gated.map((r) => r.gap_pp)) : null };
}

async function runFit(args) {
  const all = [];
  const rl = readline.createInterface({ input: fs.createReadStream(args.in) });
  for await (const line of rl) if (line) all.push(JSON.parse(line));
  const months = [...new Set(all.map((r) => r.t.slice(0, 7)))].sort();
  const testMonths = new Set(months.slice(-3));
  const result = { generated_at: new Date().toISOString(), months, test_months: [...testMonths], classes: {}, parents: {} };
  for (const klass of ['crypto', 'metals', 'index']) {
    const rows = all.filter((r) => ASSETS[r.u].klass === klass && r.p_rv != null);
    const train = rows.filter((r) => !testMonths.has(r.t.slice(0, 7)));
    const test = rows.filter((r) => testMonths.has(r.t.slice(0, 7)));
    if (train.length < 200 || test.length < 100) {
      result.classes[klass] = { n_train: train.length, n_test: test.length, method: null, note: 'too few graded rows' };
      continue;
    }
    const iso = fitIsotonic(train.map((r) => r.p), train.map((r) => r.y));
    const platt = fitPlatt(train.map((r) => r.p), train.map((r) => r.y));
    const yT = test.map((r) => r.y);
    const bIso = brier(test.map((r) => applyIso(iso, r.p)), yT);
    const bPlatt = brier(test.map((r) => applyPlatt(platt, r.p)), yT);
    const method = bIso <= bPlatt ? 'isotonic' : 'platt';
    const map = method === 'isotonic' ? iso : platt;
    const cal = (p) => (method === 'isotonic' ? applyIso(iso, p) : applyPlatt(platt, p));
    result.classes[klass] = { n_train: train.length, n_test: test.length, method, map, brier_iso_oos: bIso, brier_platt_oos: bPlatt, brier_raw_oos: brier(test.map((r) => r.p), yT) };
    for (const u of Object.keys(ASSETS).filter((x) => ASSETS[x].klass === klass)) {
      const tu = test.filter((r) => r.u === u);
      if (tu.length < 100) {
        result.parents[u] = { klass, n_test: tu.length, active: false, verdict: 'too few graded test rows' };
        continue;
      }
      const ys = tu.map((r) => r.y);
      const pc = tu.map((r) => cal(r.p));
      const brier_oos = brier(pc, ys);
      const brier_rv_baseline = brier(tu.map((r) => r.p_rv), ys);
      const rel = reliability(pc, ys, 100);
      const pass = brier_oos <= brier_rv_baseline && rel.max_gap_pp != null && rel.max_gap_pp <= 5;
      result.parents[u] = {
        klass,
        asset: ASSETS[u].asset,
        n_test: tu.length,
        touch_rate: ys.reduce((a, b) => a + b, 0) / ys.length,
        brier_oos,
        brier_rv_baseline,
        brier_raw_oos: brier(tu.map((r) => r.p), ys),
        max_bucket_gap_pp: rel.max_gap_pp,
        reliability: rel.rows,
        extrapolated_share: tu.filter((r) => r.x).length / tu.length,
        active: pass,
        method,
        map,
      };
    }
  }
  fs.writeFileSync(args.out || 'liq-fit.json', JSON.stringify(result, null, 2));
  for (const [u, r] of Object.entries(result.parents)) {
    console.log(`${u}: ${r.active ? 'PASS' : 'FAIL'}  brier_oos=${r.brier_oos?.toFixed(4)} rv=${r.brier_rv_baseline?.toFixed(4)} gap=${r.max_bucket_gap_pp?.toFixed(1)}pp n=${r.n_test} ${r.verdict ?? ''}`);
  }
}

// ----------------------------------------------------------------- main ---
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const run = { sample: runSample, grade: runGrade, fit: runFit }[cmd];
  if (!run) {
    console.error('usage: liq-odds-backtest.js sample|grade|fit [--flags]');
    process.exit(2);
  }
  run(args).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
