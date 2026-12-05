// Pure formatting and colour helpers of the UI: no DOM and no Leaflet, so they also run (and are tested) in Node.

export const NBSP = '\u00a0';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** Ukrainian plural form: pl(n, 'пересадка', 'пересадки', 'пересадок'). Fractions take the second form («1,5 пересадки»). */
export function pl(n, one, few, many) {
  if (!Number.isInteger(n)) return few;
  const a = Math.abs(n) % 100; const b = a % 10;
  if (a >= 11 && a <= 14) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

const NF = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 1 });
export const nf = (n) => NF.format(n);
export const minTxt = (m) => `${nf(m)}${NBSP}хв`;
export const trTxt = (n) => (n === 0 ? 'без пересадок' : `${nf(n)}${NBSP}${pl(n, 'пересадка', 'пересадки', 'пересадок')}`);
/** «з 2 пересадками» — instrumental case after «з». */
export const trWith = (n) => (n === 0 ? 'без пересадок' : `з ${nf(n)}${NBSP}${pl(n, 'пересадкою', 'пересадками', 'пересадками')}`);
export const upToTr = (n) => (n === 0 ? 'без пересадок' : n === 1 ? 'до 1 пересадки' : `до ${n} пересадок`);
export const stopsTxt = (n) => `${n}${NBSP}${pl(n, 'зупинка', 'зупинки', 'зупинок')}`;
export const zonesTxt = (n) => `${n}${NBSP}${pl(n, 'зона', 'зони', 'зон')}`;
/** Genitive after «з»: «3 з 5 адрес», «1 з 1 адреси». */
export const addrWord = (n) => pl(n, 'адреси', 'адрес', 'адрес');

export function meters(m) {
  const v = Math.max(0, Number(m) || 0);
  if (v >= 1000) return `${nf(Math.round(v / 100) / 10)}${NBSP}км`;
  if (v < 10) return `${Math.round(v)}${NBSP}м`;
  return `${Math.round(v / 10) * 10}${NBSP}м`;
}

/** Short duration: seconds below a minute, whole minutes otherwise. */
export function dur(s) {
  const v = Math.max(0, Number(s) || 0);
  return v < 60 ? `${Math.round(v)}${NBSP}с` : minTxt(Math.round(v / 60));
}

const PF = new Intl.NumberFormat('uk-UA', { style: 'percent', maximumFractionDigits: 0 });
/** Share as a percentage that never rounds a partial result to 0 % or 100 %. */
export function pct(x) {
  let v = Math.round(x * 100);
  if (v === 100 && x < 1) v = 99;
  if (v === 0 && x > 0) v = 1;
  return PF.format(v / 100);
}

// ------------------------------------------------------------------ dates (ISO yyyy-mm-dd, calendar days in UTC)

export const intIso = (n) => { const s = String(n); return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`; };
export const isoDate = (iso) => new Date(`${iso}T12:00:00Z`);
export const validIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') && !Number.isNaN(+isoDate(s)) && isoDate(s).toISOString().slice(0, 10) === s;
export const validTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s ?? '');

const DF_WD = new Intl.DateTimeFormat('uk-UA', { weekday: 'short', timeZone: 'UTC' });
const DF_DAY = new Intl.DateTimeFormat('uk-UA', { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' });
const DF_LONG = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const DF_SHORT = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const DF_STAMP = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' });

export const weekdayTxt = (iso) => DF_WD.format(isoDate(iso));
/** «пн, 7 грудня» */
export const dayTxt = (iso) => DF_DAY.format(isoDate(iso));
/** «7 грудня 2026 р.» */
export const dateLong = (iso) => DF_LONG.format(isoDate(iso));
/** «7 груд.» */
export const dateShort = (iso) => DF_SHORT.format(isoDate(iso));
/** Moment (ISO timestamp) in Prague time: «4 груд., 04:30». */
export function stamp(ts) {
  const d = new Date(ts);
  return ts && !Number.isNaN(+d) ? DF_STAMP.format(d) : '—';
}

/** Easter Sunday (anonymous Gregorian algorithm) as UTC milliseconds. */
function easter(y) {
  const a = y % 19; const b = Math.floor(y / 100); const c = y % 100; const d = Math.floor(b / 4); const e = b % 4;
  const f = Math.floor((b + 8) / 25); const g = Math.floor((b - f + 1) / 3); const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4); const k = c % 4; const l = (32 + 2 * e + 2 * i - h - k) % 7; const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(y, Math.floor(n / 31) - 1, (n % 31) + 1);
}
const FIXED_HOLIDAYS = new Set(['01-01', '05-01', '05-08', '07-05', '07-06', '09-28', '10-28', '11-17', '12-24', '12-25', '12-26']);
/** Czech public holiday (the timetable runs as on Sunday). */
export function isHoliday(iso) {
  if (FIXED_HOLIDAYS.has(iso.slice(5))) return true;
  const t = Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const e = easter(+iso.slice(0, 4));
  return t === e - 2 * 864e5 || t === e + 864e5;
}
export const isWeekend = (iso) => { const d = isoDate(iso).getUTCDay(); return d === 0 || d === 6; };
export const isNight = (time) => time < '05:00' || time >= '23:00';

// ------------------------------------------------------------------ search folding (same rule as the server)

export const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Folded filter text; initials also joined («i p pavlova» + «ip pavlova»), like the server's `searchKey`. */
export function foldKey(s) {
  const n = fold(s);
  const joined = n.replace(/(?<![^ ])\p{L}(?: \p{L}(?![^ ]))+/gu, (m) => m.replace(/ /g, ''));
  return joined === n ? n : `${n}  ${joined}`;
}
/** Every query word must start a word of the text; `text` is already folded. */
export function matchFolded(text, query) {
  const tokens = fold(query).split(' ').filter(Boolean);
  if (!tokens.length) return true;
  const t = ` ${text} `;
  return tokens.every((w) => t.includes(` ${w}`));
}

// ------------------------------------------------------------------ colours

/** Travel time ramp, green (fast) to red (at the limit); bins are shares of the chosen maximum. */
export const RAMP = ['#1a9850', '#66bd63', '#a6d96a', '#fee08b', '#fdae61', '#f46d43', '#d73027'];
const EDGES = [0.25, 0.4, 0.55, 0.7, 0.8, 0.9];
/** Upper bound of every bin in whole minutes (15, 24, 33, 42, 48, 54, 60 for 60); colours and legend share them. */
const rampBounds = (max) => [...EDGES.map((e) => Math.round(e * max)), max];
export function rampIndex(minutes, max) {
  const b = rampBounds(max);
  let i = 0;
  while (i < b.length - 1 && minutes > b[i]) i++;
  return i;
}
export const rampColor = (minutes, max) => RAMP[rampIndex(minutes, max)];
/** Legend labels: «≤15», 24, 33, 42, 48, 54, 60 for 60 minutes. */
export const rampTicks = (max) => rampBounds(max).map((v, i) => (i ? String(v) : `≤${v}`));

export function hex6(c) {
  let h = String(c ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g, (x) => x + x);
  return /^[0-9a-f]{6}$/i.test(h) ? `#${h.toLowerCase()}` : null;
}

function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
const INK = '#131a24';
const INK_L = luminance(INK);
/** Text colour (ink or white) with the higher contrast on a background. */
export function inkOn(bg) {
  const L = luminance(hex6(bg) ?? '#555555');
  return (L + 0.05) / (INK_L + 0.05) >= 1.05 / (L + 0.05) ? INK : '#ffffff';
}

// ------------------------------------------------------------------ PID lines

export const MODE_COLORS = { tram: '#7a0603', metro: '#1f6fb2', train: '#2b2b80', bus: '#007da8', ferry: '#00aaaa', funicular: '#a0522d', trolleybus: '#80a0c0' };
const METRO = { A: '#00a562', B: '#f8b322', C: '#cf003d' };
export const MODE_UK = {
  tram: 'трамвай', metro: 'метро', train: 'поїзд', bus: 'автобус', ferry: 'пором', funicular: 'фунікулер',
  trolleybus: 'тролейбус', cable: 'канатна дорога', gondola: 'канатна дорога', monorail: 'монорейка',
};

/** Mode and night flag of a line from its number alone (fallback when the line is not in the loaded line list). */
export function guessLine(line) {
  const s = String(line ?? '');
  if (METRO[s]) return { mode: 'metro', color: METRO[s], night: false };
  if (/^[SRUL]\d/.test(s)) return { mode: 'train', color: MODE_COLORS.train, night: false };
  if (/^P\d/.test(s)) return { mode: 'ferry', color: MODE_COLORS.ferry, night: false };
  if (s === 'LD') return { mode: 'funicular', color: MODE_COLORS.funicular, night: false };
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (n < 100) return { mode: 'tram', color: MODE_COLORS.tram, night: n >= 90 };
  return { mode: 'bus', color: MODE_COLORS.bus, night: n >= 900 && n <= 999 };
}
