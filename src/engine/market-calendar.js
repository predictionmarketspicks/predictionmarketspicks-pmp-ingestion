// US options session calendar for liquidation odds (site PERP_LIQUIDATION_ODDS U1, §1 rule 1a).
//
// Reads the SAME two files the site reads (lib/tools/nyse-holidays.json, lib/tools/nyse-early-closes.json),
// copied into data/ — test/liq-odds.test.js pins byte parity with the site checkout when it is present.
// Regular session: 9:30 AM–4:00 PM ET on an NYSE trading day; an early close ends it at the mapped time.
import { readFileSync } from 'node:fs';

const HOLIDAYS = new Set(JSON.parse(readFileSync(new URL('../../data/nyse-holidays.json', import.meta.url), 'utf8')));
const EARLY_CLOSES = new Map(
  Object.entries(JSON.parse(readFileSync(new URL('../../data/nyse-early-closes.json', import.meta.url), 'utf8'))).map(
    ([iso, hhmm]) => {
      const [h, m] = String(hhmm).split(':').map(Number);
      return [iso, h * 60 + m];
    },
  ),
);

const OPEN_MINUTE = 9 * 60 + 30;
const REGULAR_CLOSE_MINUTE = 16 * 60;

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});

/** ET wall-clock parts for an instant. */
export function etParts(now = new Date()) {
  const p = Object.fromEntries(ET_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday,
    minuteOfDay: Number(p.hour) * 60 + Number(p.minute),
    second: Number(p.second),
  };
}

function isTradingDate(isoDate, weekday) {
  return weekday !== 'Sat' && weekday !== 'Sun' && !HOLIDAYS.has(isoDate);
}

export function closeMinuteOn(isoDate) {
  return EARLY_CLOSES.get(isoDate) ?? REGULAR_CLOSE_MINUTE;
}

/** Is the regular US options session open at `now`? The close minute itself is closed (16:00:00 → closed). */
export function isSessionOpen(now = new Date()) {
  const { date, weekday, minuteOfDay } = etParts(now);
  if (!isTradingDate(date, weekday)) return false;
  return minuteOfDay >= OPEN_MINUTE && minuteOfDay < closeMinuteOn(date);
}

/** The ET date of the session `now` belongs to (the cache-key component; §1 rule 2). */
export function sessionDate(now = new Date()) {
  return etParts(now).date;
}

// The UTC instant of HH:MM ET on an ET calendar date. ET is UTC−5 or UTC−4; try both and keep the one that
// reads back as the wanted wall clock, so DST transitions need no tz library.
function etInstant(isoDate, minuteOfDay) {
  const [y, mo, d] = isoDate.split('-').map(Number);
  for (const offsetH of [5, 4]) {
    const t = new Date(Date.UTC(y, mo - 1, d, Math.floor(minuteOfDay / 60) + offsetH, minuteOfDay % 60));
    const p = etParts(t);
    if (p.date === isoDate && p.minuteOfDay === minuteOfDay) return t;
  }
  return null;
}

/** Next regular-session open strictly after `now` (or the current session's open if it has not started yet). */
export function nextOpenAt(now = new Date()) {
  const start = etParts(now);
  for (let i = 0; i < 15; i++) {
    const probe = new Date(now.getTime() + i * 86_400_000);
    const { date, weekday } = etParts(probe);
    if (!isTradingDate(date, weekday)) continue;
    if (i === 0 && date === start.date && start.minuteOfDay >= OPEN_MINUTE) continue;
    const t = etInstant(date, OPEN_MINUTE);
    if (t && t.getTime() > now.getTime()) return t;
  }
  return null;
}
