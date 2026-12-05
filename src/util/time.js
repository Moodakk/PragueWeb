/** Date/time helpers. Dates are integers YYYYMMDD, times are seconds after local midnight. */

export function ymdToInt(s) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const v = Number(m[1] + m[2] + m[3]);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return v;
}

export function intToIso(v) {
  const s = String(v);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function toUtc(v) {
  return Date.UTC(Math.floor(v / 10000), Math.floor(v / 100) % 100 - 1, v % 100);
}

function fromUtc(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

export function addDays(v, n) {
  return fromUtc(toUtc(v) + n * 86400000);
}

export function daysBetween(a, b) {
  return Math.round((toUtc(b) - toUtc(a)) / 86400000);
}

/** 0 = Monday … 6 = Sunday */
export function weekday(v) {
  return (new Date(toUtc(v)).getUTCDay() + 6) % 7;
}

export function parseTime(s) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s).trim());
  if (!m) return null;
  const h = +m[1]; const mi = +m[2]; const se = m[3] ? +m[3] : 0;
  if (mi > 59 || se > 59) return null;
  return h * 3600 + mi * 60 + se;
}

const pad = (n) => String(n).padStart(2, '0');

/** Formats seconds as HH:MM, truncating seconds; wraps past midnight. */
export function hhmm(sec) {
  let m = Math.floor(sec / 60);
  m = ((m % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** Current local date/time in the given IANA zone. */
export function zonedNow(timeZone = 'Europe/Prague', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return {
    date: get('year') * 10000 + get('month') * 100 + get('day'),
    seconds: get('hour') * 3600 + get('minute') * 60 + get('second'),
  };
}

/**
 * Nearest weekday (Mon–Fri) inside [start, end] whose `timeSec` is still upcoming.
 * Falls back to the first weekday in the range, then to the range start.
 */
export function defaultQueryDate(start, end, timeSec, now = zonedNow()) {
  for (let d = Math.max(start, now.date); d <= end; d = addDays(d, 1)) {
    if (weekday(d) > 4) continue;
    if (d === now.date && now.seconds >= timeSec) continue;
    return d;
  }
  for (let d = start; d <= end; d = addDays(d, 1)) if (weekday(d) <= 4) return d;
  return start;
}

const CZ_DAYS = ['pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota', 'neděle'];
const UA_DAYS = ['понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота', 'неділя'];

export function czDate(v) {
  return `${CZ_DAYS[weekday(v)]} ${v % 100}. ${Math.floor(v / 100) % 100}. ${Math.floor(v / 10000)}`;
}

export function uaDate(v) {
  return `${UA_DAYS[weekday(v)]}, ${pad(v % 100)}.${pad(Math.floor(v / 100) % 100)}.${Math.floor(v / 10000)}`;
}
