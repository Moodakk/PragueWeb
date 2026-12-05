#!/usr/bin/env node
/**
 * Acceptance checks of the MVP (spec «Приймання MVP», items 1–6) on the active data version.
 * Prints a Ukrainian report, writes it to data/verify/<version>.md; exit code 1 if any check fails.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { openEngine, Lru } from '../src/engine/engine.js';
import { rankAll, closestReason, compareAggregates } from '../src/engine/ranking.js';
import { normalizeLimits, routeCost, evaluateOrigin, closestOrigin, compareRoutes, splitMinutes, displayTimes } from '../src/engine/evaluate.js';
import { pointSources } from '../src/engine/attach.js';
import { exportCsv, shortlistText, exportFileName, EXPORT_KINDS } from '../src/export.js';
import { createApp } from '../src/server/server.js';
import { sha1File } from '../src/import/build-version.js';
import { openZip } from '../src/util/zip.js';
import { readCsv, parseCsvLine } from '../src/util/csv.js';
import { haversine, sjtskToWgs } from '../src/util/geo.js';
import { ymdToInt, intToIso, addDays, daysBetween, weekday, parseTime, hhmm } from '../src/util/time.js';
import { loadJson } from '../src/util/binio.js';

const HELP = `Перевірка критеріїв приймання MVP (пункти 1–6 специфікації) на активній версії даних.

  npm run verify
  node scripts/verify.js --date 2026-12-07 --weekend 2026-12-12
  node scripts/verify.js --time 07:30 --no-http

  --date РРРР-ММ-ДД      робочий день (типово 2026-12-07 або перший робочий день періоду дії розкладу)
  --weekend РРРР-ММ-ДД   вихідний день (типово перша субота після --date)
  --time ГГ:ХХ           час прибуття (типово з config.json)
  --out ФАЙЛ             куди записати звіт (типово data/verify/<версія>.md)
  --no-http              без перевірки HTTP API на тимчасовому сервері

Код виходу: 0 — усе пройдено (⚠ допустимі), 1 — є помилки ✗, 2 — невірні параметри або немає даних.`;

const opts = { http: true };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  let a = argv[i]; let v;
  const eq = a.indexOf('=');
  if (a.startsWith('--') && eq > 0) { v = a.slice(eq + 1); a = a.slice(0, eq); }
  const val = () => v ?? argv[++i];
  if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0); }
  else if (a === '--date') opts.date = val();
  else if (a === '--weekend') opts.weekend = val();
  else if (a === '--time') opts.time = val();
  else if (a === '--out') opts.out = val();
  else if (a === '--no-http') opts.http = false;
  else { console.error(`Невідомий параметр: ${argv[i]}\n\n${HELP}`); process.exit(2); }
}

// ------------------------------------------------------------------ report

const report = [];
const counts = { pass: 0, warn: 0, fail: 0 };
const ICON = { pass: '✓', warn: '⚠', fail: '✗' };
const line = (s = '') => { report.push(s); console.log(s); };
const mark = (kind, text, detail) => { counts[kind]++; line(`- ${ICON[kind]} ${text}${detail ? ` — ${detail}` : ''}`); };
const pass = (t, d) => mark('pass', t, d);
const warn = (t, d) => mark('warn', t, d);
const fail = (t, d) => mark('fail', t, d);
const note = (t) => line(`- ${t}`);
const check = (ok, t, d) => { (ok ? pass : fail)(t, d); return !!ok; };
const cell = (c) => String(c ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function table(head, rows) {
  line('');
  line(`| ${head.map(cell).join(' | ')} |`);
  line(`|${head.map(() => '---').join('|')}|`);
  for (const r of rows) line(`| ${r.map(cell).join(' | ')} |`);
  line('');
}

async function section(title, fn) {
  line(''); line(`## ${title}`); line('');
  const t0 = Date.now();
  try { await fn(); } catch (err) { fail('розділ перервано помилкою', (err.stack ?? String(err)).split('\n').slice(0, 4).join(' ⏎ ')); }
  line(''); line(`_Розділ виконано за ${((Date.now() - t0) / 1000).toFixed(1)} с._`);
}

// ------------------------------------------------------------------ helpers

const iso = (d) => intToIso(d);
const signed = (n) => (n > 0 ? `+${n}` : String(n));
const fmtJ = (j) => (j ? `${j.minutes} хв, ${j.transfers} пер.${j.kind === 'walk' ? ' (пішки)' : ''}` : '—');
const idosDate = (d) => `${String(d % 100).padStart(2, '0')}.${String(Math.floor(d / 100) % 100).padStart(2, '0')}.${Math.floor(d / 10000)}`;

/** First [lat, lon] pair of nested coordinates (Prague: latitude ≈ 50 > longitude ≈ 14, so the order does not matter). */
function firstPair(x) {
  if (!Array.isArray(x)) return null;
  if (x.length >= 2 && typeof x[0] === 'number' && typeof x[1] === 'number') return [Math.max(x[0], x[1]), Math.min(x[0], x[1])];
  for (const y of x) { const p = firstPair(y); if (p) return p; }
  return null;
}

/** Violations of the route arithmetic shown on the card (empty when the journey is consistent). */
function journeyIssues(j, T, date) {
  const bad = [];
  let sum = 0;
  for (const s of j.steps) sum += s.seconds + (s.type === 'ride' ? s.layover || 0 : 0);
  if (Math.abs(sum - j.seconds) > 1) bad.push(`сума кроків ${sum} с ≠ ${j.seconds} с`);
  if (j.walkMin + j.waitMin + j.rideMin !== j.minutes) bad.push(`пішки + очікування + їзда ${j.walkMin}+${j.waitMin}+${j.rideMin} ≠ ${j.minutes}`);
  if (j.minutes !== Math.ceil(j.seconds / 60)) bad.push(`${j.minutes} хв ≠ ⌈${j.seconds} с / 60⌉`);
  if (j.leaveSec + j.minutes * 60 !== j.arriveSec) bad.push(`вихід ${j.leave} + ${j.minutes} хв ≠ прибуття ${j.arrive}`);
  if (j.arriveSec > T) bad.push(`прибуття ${j.arrive} після ${hhmm(T)}`);
  const tr = j.steps.filter((s) => s.type === 'transfer').length;
  if (tr !== j.transfers) bad.push(`кроків пересадки ${tr} ≠ ${j.transfers}`);
  if (j.steps[0]?.type !== 'walk' && j.steps[0]?.type !== 'wait') bad.push(`перший крок «${j.steps[0]?.type}»`);
  if (j.kind === 'transit') {
    if (typeof j.idos !== 'string' || !j.idos.startsWith('https://idos.cz/pid/spojeni/vysledky/?')) bad.push('немає посилання IDOS');
    else {
      const u = new URL(j.idos).searchParams;
      if (u.get('date') !== idosDate(date) || u.get('time') !== hhmm(T) || u.get('arr') !== 'true') {
        bad.push(`IDOS: date=${u.get('date')} time=${u.get('time')} arr=${u.get('arr')}`);
      }
    }
  }
  return bad;
}

/** Walking seconds between two addresses over the walk graph (real crossings of tracks and rivers). */
function walkBetween(E, iA, iB) {
  const { B, cfg } = E;
  const src = pointSources(B, E.split, cfg, B.aEdge[iA], B.aT[iA], B.aSnap[iA]);
  const dst = pointSources(B, E.split, cfg, B.aEdge[iB], B.aT[iB], B.aSnap[iB]);
  E.dj.run(E.csr, src, 3 * 3600);
  let best = Infinity;
  for (const [v, t] of dst) best = Math.min(best, E.dj.dist[v] + t);
  return best;
}

/** Trips of the app timetable running on `d` (all, and with a stop template = usable by the router). */
function appTrips(G, d) {
  const m = G.meta; const nDays = m.serviceNumDays; const di = daysBetween(m.serviceBaseDate, d);
  let all = 0; let tpl = 0;
  for (let t = 0; t < G.tripService.length; t++) {
    const s = G.tripService[t];
    if (s < 0 || di < 0 || di >= nDays || G.serviceDays[s * nDays + di] !== 1) continue;
    all++;
    if (G.tripTplStart[t] >= 0) tpl++;
  }
  return { all, tpl };
}

// ------------------------------------------------------------------ data

const t00 = Date.now();
const cfg = loadConfig();
let E;
try { E = openEngine(cfg); } catch (err) { console.error(`Не вдалося відкрити дані: ${err.message}`); process.exit(2); }
if (!E) { console.error('Даних ще немає: спершу виконайте «npm run import».'); process.exit(2); }
const { B, BJ, G, V, VJ } = E;

const T = parseTime(opts.time ?? cfg.defaults.arrivalTime);
if (T === null || T < 0 || T >= 86400) { console.error(`Невірний час: ${opts.time} (очікується ГГ:ХХ).\n\n${HELP}`); process.exit(2); }
const inRange = (d) => d !== null && d >= E.validFrom && d <= E.validTo;
function scan(from, pred) {
  for (let d = from; d <= E.validTo; d = addDays(d, 1)) if (d >= E.validFrom && pred(d)) return d;
  return null;
}
function argDate(s, name) {
  const d = ymdToInt(s);
  if (d === null) { console.error(`Невірна дата ${name}: ${s} (очікується РРРР-ММ-ДД).`); process.exit(2); }
  if (!inRange(d)) { console.error(`Дата ${name} ${iso(d)} поза періодом дії розкладу ${iso(E.validFrom)} – ${iso(E.validTo)}.`); process.exit(2); }
  return d;
}
const D = opts.date ? argDate(opts.date, '--date') : inRange(20261207) ? 20261207 : scan(E.validFrom, (d) => weekday(d) < 5);
const W = opts.weekend ? argDate(opts.weekend, '--weekend')
  : scan(addDays(D, 1), (d) => weekday(d) === 5) ?? scan(E.validFrom, (d) => weekday(d) >= 5);
if (D === null) { console.error('У періоді дії розкладу немає робочого дня.'); process.exit(2); }

const query = (q) => {
  const Q = E.query({ time: hhmm(T), ...q });
  if (Q.error) throw new Error(`${Q.error}: ${Q.message}`);
  return Q;
};
const QD = query({ date: iso(D) });

line(`# Перевірка приймання MVP — ${E.id}`);
line('');
line(`Розклад PID дійсний ${iso(E.validFrom)} – ${iso(E.validTo)}; база адрес і пішохідної мережі ${VJ.baseId}.`);
line(`Робочий день ${iso(D)}, вихідний ${W ? iso(W) : '— (немає в періоді)'}; прибуття до ${hhmm(T)}; ліміти за замовчуванням ${QD.lim.maxMinutes} хв, ${QD.lim.maxTransfers} пересадки, сортування «${QD.lim.sort}».`);
line(`Запуск ${new Date().toISOString()}, Node ${process.version}. Позначки: ✓ виконано, ⚠ потребує уваги (пояснено), ✗ помилка.`);

const T0 = 28800;
const ONE = Int32Array.from([0]);
const synth = (K, entries) => ({
  K, T: T0, idxStart: Int32Array.from(entries.start), idxEntry: Int32Array.from(entries.alpha.map((_, i) => i)),
  bAlpha: entries.alpha, bTime: entries.board, bWalk: entries.walk, bVeh: entries.veh,
});
const limits = (q) => normalizeLimits(cfg, { maxMinutes: 60, maxTransfers: 2, sort: 'transfers', ...q });

await section('1. Арифметика маршруту: тестовий маршрут 45 хв і реальні картки', async () => {
  note('Тестовий маршрут зі специфікації: пішки 7 + запас на посадку 2 + трамвай 16 + пересадка пішки 3 + очікування 4 + метро 8 + пішки 5 хв, прибуття до 08:00.');
  const R1 = synth(2, { start: [0, 0, 1], alpha: [T0], board: [26640], walk: [480], veh: [2] });
  const p = evaluateOrigin(R1, ONE, [420], 0, 1, Infinity, limits()).transfers;
  const disp = p && displayTimes(p.leave, p.seconds, T0);
  const parts = splitMinutes([900, 360, 1440], 45);
  check(p && p.seconds === 2700 && p.minutes === 45 && p.transfers === 1 && p.walk === 900, 'тривалість 45 хв, 1 пересадка, пішки 15 хв',
    p ? `${p.seconds} с = ${p.minutes} хв, ${p.transfers} пер., пішки ${p.walk / 60} хв` : 'маршрут не знайдено');
  check(disp && hhmm(disp.leave) === '07:15' && hhmm(disp.arrive) === '08:00' && disp.early === 0, 'вихід з дому 07:15, прибуття 08:00',
    disp ? `${hhmm(disp.leave)} → ${hhmm(disp.arrive)}` : '');
  check(parts.join(',') === '15,6,24', 'картка: 15 хв пішки, 6 хв очікування, 24 хв їзди — разом 45', parts.join(' + '));

  const rt = rankAll(E, QD);
  const n = Math.min(40, B.sAddr.length);
  let journeys = 0; const issues = [];
  for (let k = 0; k < n; k++) {
    const s = Math.floor(((k + 0.5) * B.sAddr.length) / n);
    const r = E.route({ sample: s }, QD);
    if (r.error) { issues.push(`точка ${s}: ${r.error}`); continue; }
    for (const j of [r.main, r.alt, r.closest]) {
      if (!j) continue;
      journeys++;
      for (const b of journeyIssues(j, QD.T, QD.date)) issues.push(`${r.origin.label}: ${b}`);
    }
    const ok = !!rt.st.ok[s];
    if (ok !== !!r.main || (ok && (rt.st.min[s] !== r.main.minutes || rt.st.tr[s] !== r.main.transfers))) {
      issues.push(`${r.origin.label}: у списку ${ok ? `${rt.st.min[s]} хв, ${rt.st.tr[s]} пер.` : 'не підходить'}, у картці ${fmtJ(r.main)}`);
    }
  }
  check(!issues.length, `${n} реальних адрес (рівномірно з усіх зон), ${journeys} маршрутів: кроки складаються в загальний час, хвилини пішки + очікування + їзди = підсумок, вихід + тривалість = прибуття ≤ ${hhmm(QD.T)}, пересадки й посилання IDOS правильні, картка збігається зі списком`,
    issues.slice(0, 6).join('; '));
});

await section('2. Ліміти (60:00 / 60:01, пересадки) і два режими сортування', async () => {
  const R2 = synth(3, { start: [0, 1, 2, 2], alpha: [28620, 28680], board: [26520, 27060], walk: [60, 60], veh: [1, 2] });
  const r2 = evaluateOrigin(R2, ONE, [300], 0, 1, Infinity, limits());
  const A = r2.transfers; const F = r2.fastest;
  check(A?.minutes === 42 && A?.transfers === 0, 'режим «менше пересадок»: прямий маршрут 42 хв вище за 34 хв з 1 пересадкою', fmtJ(A));
  check(F?.minutes === 34 && F?.transfers === 1, 'режим «найшвидше»: вище маршрут 34 хв з 1 пересадкою', fmtJ(F));
  check(A && F && compareRoutes(A, F, 'transfers') < 0 && compareRoutes(A, F, 'fastest') > 0, 'порядок у списках (compareRoutes) змінюється разом із режимом');

  const lim = limits();
  const R60 = (board, K = 1) => synth(K, { start: [...Array(K).fill(0), 1], alpha: [T0], board: [board], walk: [0], veh: [K] });
  const at60 = evaluateOrigin(R60(25620), ONE, [300], 0, 1, Infinity, lim).transfers;
  check(at60?.seconds === 3600, 'рівно 60:00 від дверей до дверей проходить ліміт 60 хв', at60 ? `${at60.seconds} с` : 'відфільтровано');
  const r61 = R60(25619);
  const c61 = closestOrigin(r61, ONE, [300], 0, 1, Infinity, lim);
  const why61 = closestReason(c61, lim);
  check(!evaluateOrigin(r61, ONE, [300], 0, 1, Infinity, lim).transfers && c61?.seconds === 3601 && why61.kind === 'minutes' && why61.minutes === 61,
    '60:01 відфільтровано, пояснення «найшвидше 61 хв»', `${c61?.seconds} с, причина ${why61.kind}`);
  const r3 = R60(26000, 4);
  const c3 = closestOrigin(r3, ONE, [300], 0, 1, Infinity, lim);
  const why3 = closestReason(c3, lim);
  check(!evaluateOrigin(r3, ONE, [300], 0, 1, Infinity, lim).transfers && c3?.transfers === 3 && why3.kind === 'transfers',
    'маршрут із 3 пересадками відфільтровано, пояснення «лише з 3 пересадками»', `${c3?.seconds} с, ${c3?.transfers} пер., причина ${why3.kind}`);
  const up = cfg.limits.maxMinutesUpperBound;
  check(normalizeLimits(cfg, { maxTransfers: 3 }).maxTransfers <= 2 && normalizeLimits(cfg, { maxMinutes: 200 }).maxMinutes === up
    && E.query({ date: iso(D), maxTransfers: 5 }).lim.maxTransfers <= 2, `ліміти не піднімаються вище ${up} хв і 2 пересадок`);

  const rt = rankAll(E, query({ date: iso(D), sort: 'transfers' }));
  const rf = rankAll(E, query({ date: iso(D), sort: 'fastest' }));
  check(rt.summary.points.suitable === rf.summary.points.suitable && rt.zones.length === rf.zones.length
    && rt.summary.stops.nodesSuitable === rf.summary.stops.nodesSuitable,
  'обидва режими відбирають ті самі придатні місця (змінюється лише порядок і обраний маршрут)',
  `${rt.summary.points.suitable} точок, ${rt.zones.length} зон, ${rt.summary.stops.nodesSuitable} зупинок`);
  const byGroup = new Map(rf.stops.map((s) => [s.group, s]));
  let worse = 0; let compared = 0;
  for (const s of rt.stops) {
    const f = byGroup.get(s.group);
    if (!s.ok || !f?.ok) continue;
    compared++;
    if (s.transfers > f.transfers || routeCost(f.seconds, f.leave, QD.T) > routeCost(s.seconds, s.leave, QD.T) + 1e-9) worse++;
  }
  check(!worse, `для кожної з ${compared} зупинок «менше пересадок» не дає більше пересадок, а «найшвидше» — не довшу дорогу`, worse ? `${worse} порушень` : '');
  const badOrder = (list, sort, cmp) => {
    let bad = 0; let prev = null;
    for (const x of list) { if (!x.ok) continue; if (prev && cmp(prev, x, sort) > 0) bad++; prev = x; }
    return bad;
  };
  const order = badOrder(rt.stops, 'transfers', compareRoutes) + badOrder(rf.stops, 'fastest', compareRoutes)
    + badOrder(rt.zones, 'transfers', compareAggregates) + badOrder(rf.zones, 'fastest', compareAggregates);
  check(!order, 'зони й зупинки впорядковані за правилом обраного режиму', order ? `${order} порушень порядку` : '');

  const rs = rankAll(E, query({ date: iso(D), maxMinutes: 30, maxTransfers: 0 }));
  let viol = 0;
  for (const s of rs.stops) {
    if (s.ok) { if (s.minutes > 30 || s.transfers !== 0) viol++; }
    else if (s.reason?.kind === 'minutes' && !(s.reason.minutes > 30)) viol++;
    else if (s.reason?.kind === 'transfers' && !(s.reason.transfers > 0 && s.reason.minutes <= 30)) viol++;
  }
  for (const z of rs.zones) if (z.maxMinutes > 30 || z.medTransfers !== 0) viol++;
  for (const z of rt.zones) if (z.maxMinutes > QD.lim.maxMinutes) viol++;
  for (const s of rt.stops) if (s.ok && (s.minutes > QD.lim.maxMinutes || s.transfers > QD.lim.maxTransfers)) viol++;
  check(!viol, `суворий запит (30 хв, без пересадок): ${rs.summary.stops.nodesSuitable} зупинок і ${rs.zones.length} зон у лімітах, причини відмов правильні; у стандартному запиті ніщо не перевищує ${QD.lim.maxMinutes} хв і ${QD.lim.maxTransfers} пересадок`,
    viol ? `${viol} порушень` : '');
});

await section("3. Конкретна адреса: бар'єри (колії, річка) і точки біля клініки", async () => {
  const pairs = [['Sedlec', 22253301, 22732292], ['Kolovraty', 22579559, 73909246], ['Hlubočepy', 21998591, 21998833], ['Dejvice', 22186620, 22187006]];
  const rows = []; let bad = 0;
  for (const [place, a, b] of pairs) {
    const iA = E.addressIndexByAdm(a); const iB = E.addressIndexByAdm(b);
    if (iA < 0 || iB < 0) { warn(`${place}: адрес ${a} / ${b} немає в базі цієї версії`); continue; }
    const dist = haversine(B.aLat[iA], B.aLon[iA], B.aLat[iB], B.aLon[iB]);
    const walk = walkBetween(E, iA, iB);
    const ratio = (walk * cfg.walkSpeedMps) / dist;
    const rA = E.route({ adm: String(a) }, QD); const rB = E.route({ adm: String(b) }, QD);
    const probs = [];
    for (const [r, adm, i] of [[rA, a, iA], [rB, b, iB]]) {
      const j = r.main ?? r.closest;
      if (r.error || !j) { probs.push(`${adm}: ${r.error ?? 'немає маршруту'}`); continue; }
      if (r.origin.kind !== 'address' || r.origin.adm !== adm) probs.push(`${adm}: підмінено на ${r.origin.kind} ${r.origin.adm}`);
      if (!(r.origin.snapDistance <= cfg.snap.maxDistanceMeters)) probs.push(`${adm}: до вулиці ${r.origin.snapDistance} м`);
      const p0 = firstPair(j.shapes[0]?.coords);
      const off = p0 ? haversine(p0[0], p0[1], B.aLat[i], B.aLon[i]) : Infinity;
      if (!(off <= 5)) probs.push(`${adm}: лінія маршруту починається за ${Math.round(off)} м від будинку`);
      if (j.steps[0]?.type !== 'walk') probs.push(`${adm}: перший крок не пішки`);
      probs.push(...journeyIssues(j, QD.T, QD.date).map((x) => `${adm}: ${x}`));
    }
    const jA = rA.main ?? rA.closest; const jB = rB.main ?? rB.closest;
    if (jA && jB && JSON.stringify(jA.steps) === JSON.stringify(jB.steps)) probs.push('однакові маршрути');
    if (!(ratio >= 2)) probs.push(`обхід лише ×${ratio.toFixed(1)}`);
    if (probs.length) bad++;
    rows.push([place, `${E.addressLabel(iA)} ↔ ${E.addressLabel(iB)}`, `${Math.round(dist)} м`, `${Math.round(walk / 60)} хв (×${ratio.toFixed(1)})`,
      fmtJ(jA), fmtJ(jB), probs.length ? `✗ ${probs.join('; ')}` : '✓']);
  }
  table(['Місце', 'Сусідні адреси', 'Навпростець', 'Пішки мережею', 'Маршрут A', 'Маршрут B', 'Висновок'], rows);
  check(!bad && rows.length >= 3, "будинки по різні боки колій чи річки: пішки лише реальними переходами (обхід ≥ ×2), у кожної адреси свій маршрут від власних дверей, без підміни зупинкою чи центром району",
    bad ? `${bad} пар із проблемами` : `${rows.length} пари`);

  for (const [adm, maxMin, what] of [[cfg.clinic.admCode, 2, 'Адреса самої клініки'], [21730652, 8, 'Ječná 508/10 (сусідній квартал)']]) {
    const o = E.origin({ adm: String(adm) });
    const r = E.route({ adm: String(adm) }, QD);
    const w = o.access?.walkOnly;
    check(!o.error && Number.isFinite(w) && w <= maxMin * 60 && r.main?.kind === 'walk',
      `${what}: маршрут пішки ${Number.isFinite(w) ? Math.ceil(w / 60) : '—'} хв, без транспорту`, o.error ?? `${o.label}; картка: ${fmtJ(r.main)}`);
  }
  let unsnapped = 0; let firstUnsnapped = -1;
  for (let i = 0; i < B.aEdge.length; i++) if (B.aEdge[i] < 0) { unsnapped++; if (firstUnsnapped < 0) firstUnsnapped = i; }
  if (firstUnsnapped >= 0) {
    const r = E.route({ adm: String(B.aAdm[firstUnsnapped]) }, QD);
    check(r.error === 'no_street' && !r.main, `${unsnapped} із ${B.aAdm.length} адрес без пішохідної мережі в межах ${cfg.snap.maxDistanceMeters} м отримують пояснення, а не маршрут від підставної точки`,
      `${E.addressLabel(firstUnsnapped)}: ${r.error ?? fmtJ(r.main)}`);
  } else pass('усі адреси мають пішохідну мережу в межах ліміту прив’язки');
});

const UA_DAY = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'нд'];
const dayLabel = (d) => `${iso(d)} (${UA_DAY[weekday(d)]})`;
const findSrc = (file) => (file ? [cfg.paths.downloads, cfg.paths.data].map((d) => path.resolve(d, file)).find((f) => fs.existsSync(f)) ?? null : null);

await section('4. Повнота: 57 міських частин, зони, адреси, зупинки; звірка з джерелами', async () => {
  const r = rankAll(E, QD); const S = r.summary;
  const { zones: Z, points: P, stops: St, districts: Dd } = S;
  table(['Що порахувано', 'Кількість'], [
    ['Міські частини (MOMC): усього / з придатними адресами / з поясненням, чому ні', `${Dd.total} / ${Dd.withResult} / ${Dd.explained}`],
    ['Зони 400 × 400 м у межах Праги', Z.cells],
    ['— з перевіреними адресами: придатні / без придатних', `${Z.withAddresses}: ${Z.suitable} / ${Z.noSuitable}`],
    ['— без адрес (ліс, поле, вода) / з адресами без пішохідної мережі', `${Z.noAddress} / ${Z.dataGap}`],
    ['Перевірені адресні точки зон: придатні / помилки розрахунку', `${P.checked}: ${P.suitable} / ${P.errors}`],
    ['Адреси RÚIAN для перевірки конкретного будинку', P.addresses],
    ['Платформи PID у Празі / з відправленнями у вікні перед дедлайном', `${St.platformsInPrague} / ${St.platformsServed}`],
    ['Зупинки (вузли) у Празі / обслуговувані / придатні / помилки', `${St.nodesInPrague} / ${St.nodesServed} / ${St.nodesSuitable} / ${St.errors}`],
    ['Розклад PID: записи зупинок / лінії / рейси / зупинення рейсів', `${S.gtfs.stopRecords} / ${S.gtfs.routes} / ${S.gtfs.trips} / ${S.gtfs.stopEvents}`],
  ]);
  const ranks = new Set(r.districts.map((d) => d.rank));
  const unexplained = r.districts.filter((d) => (d.ok ? d.reason !== null : !d.reason?.kind));
  check(Dd.total === 57 && BJ.districts.length === 57 && r.districts.length === 57 && ranks.size === 57 && Dd.withResult + Dd.explained === 57 && !unexplained.length,
    'усі 57 міських частин мають місце в рейтингу; кожна без придатних адрес має пояснення', unexplained.map((d) => d.name).join(', '));
  for (const d of r.districts.filter((x) => !x.ok)) note(`${d.name}: ${d.reason.kind}${d.reason.minutes ? ` (найшвидше ${d.reason.minutes} хв, ${d.reason.transfers} пер.)` : ''}`);
  const zr = r.zones.every((z, i) => z.rank === i + 1);
  check(Z.cells === Z.withAddresses + Z.noAddress + Z.dataGap && Z.withAddresses === Z.suitable + Z.noSuitable && Z.suitable === r.zones.length
    && r.cells.length === Z.withAddresses && zr && Z.cells === BJ.stats.cells && Z.noAddress === BJ.stats.cellsNoAddress && Z.dataGap === BJ.stats.cellsDataGap,
  `кожна з ${Z.cells} зон врахована рівно один раз: ${Z.suitable} придатних, ${Z.noSuitable} без придатних точок, ${Z.noAddress} без адрес, ${Z.dataGap} — прогалина даних (адреси є, але жодна не прив’язується до пішохідної мережі)`);
  let okCount = 0; for (let s = 0; s < B.sAddr.length; s++) okCount += r.st.ok[s] ? 1 : 0;
  check(P.checked === B.sAddr.length && P.checked === BJ.stats.zoneSamples && P.suitable === okCount && P.errors === 0 && P.addresses === B.aAdm.length,
    `${P.checked} адресних точок зон перераховано без помилок; ${P.suitable} у лімітах`);
  const noReason = r.stops.filter((s) => !s.ok && !s.error && !s.reason?.kind);
  check(St.errors === 0 && r.stops.length === St.nodesInPrague && r.stops.filter((s) => s.ok).length === St.nodesSuitable
    && r.stops.filter((s) => s.served).length === St.nodesServed && !noReason.length,
  `усі ${St.nodesInPrague} зупинок Праги в списку; ${St.nodesInPrague - St.nodesServed} без відправлень у вікні перед ${hhmm(T)} позначені «немає обслуговування», решта без придатного маршруту — з причиною`,
  noReason.slice(0, 5).map((s) => s.name).join(', '));

  let snapped = 0; for (let i = 0; i < B.aEdge.length; i++) snapped += B.aEdge[i] >= 0 ? 1 : 0;
  check(BJ.stats.addresses === B.aAdm.length && BJ.stats.addressesSnapped === snapped && BJ.stats.districts === 57 && !(BJ.stats.districtsWithoutSamples?.length),
    `база ${BJ.id}: ${B.aAdm.length} адрес, ${snapped} прив’язано до пішохідної мережі (≤ ${cfg.snap.maxDistanceMeters} м), кожна міська частина має перевірені точки`);

  // raw GTFS: row counts and trips running on each checked day
  const gz = findSrc(VJ.gtfs.file);
  if (!gz) warn(`архів розкладу ${VJ.gtfs.file} уже видалено — звірку з сирим GTFS пропущено`);
  else if ((await sha1File(gz)) !== VJ.gtfs.sha1) warn(`${VJ.gtfs.file} змінився після імпорту (нове завантаження) — звірку пропущено; наступне оновлення створить нову версію`);
  else {
    const z = await openZip(gz);
    try {
      const rowsOf = async (name, fn) => { let n = 0; await readCsv(await z.stream(name), {}, (f, h) => { n++; fn?.(f, h); }); return n; };
      const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
      const cal = new Map(); const exc = new Map();
      if (z.has('calendar.txt')) {
        await rowsOf('calendar.txt', (f, h) => cal.set(f[h.get('service_id')], {
          days: DAYS.map((k) => f[h.get(k)] === '1'), start: Number(f[h.get('start_date')]), end: Number(f[h.get('end_date')]),
        }));
      }
      if (z.has('calendar_dates.txt')) await rowsOf('calendar_dates.txt', (f, h) => exc.set(`${f[h.get('service_id')]}|${f[h.get('date')]}`, f[h.get('exception_type')]));
      const active = (sid, d) => {
        const e = exc.get(`${sid}|${d}`);
        if (e === '1') return true;
        if (e === '2') return false;
        const c = cal.get(sid);
        return !!c && d >= c.start && d <= c.end && c.days[weekday(d)];
      };
      const tripSvc = [];
      const nTrips = await rowsOf('trips.txt', (f, h) => tripSvc.push(f[h.get('service_id')]));
      const nStops = await rowsOf('stops.txt'); const nRoutes = await rowsOf('routes.txt');
      check(nStops === S.gtfs.stopRecords && nRoutes === S.gtfs.routes && nTrips === S.gtfs.trips,
        `сирий GTFS (${VJ.gtfs.file}, SHA-1 збігається): ${nStops} зупинок, ${nRoutes} ліній, ${nTrips} рейсів — усі імпортовано`, `${S.gtfs.stopRecords} / ${S.gtfs.routes} / ${S.gtfs.trips}`);
      const rows = []; let same = true;
      for (const d of [D, W].filter(Boolean)) {
        let raw = 0; for (const sid of tripSvc) if (active(sid, d)) raw++;
        const app = appTrips(G, d);
        if (raw !== app.all) same = false;
        rows.push([dayLabel(d), raw, app.all, app.tpl, app.all - app.tpl]);
      }
      table(['День', 'Рейсів за GTFS (calendar + calendar_dates)', 'Рейсів у застосунку', 'з них з розкладом зупинок', 'без зупинок для посадки'], rows);
      check(same, 'календар обслуговування застосовано точно: на кожен перевірений день у розрахунок потрапляють ті самі рейси, що й за сирим GTFS');
    } finally { z.close(); }
  }

  // RÚIAN: every Prague address point with coordinates is in the base at the same place
  const rs = BJ.sources.ruian; const rf = findSrc(rs?.file);
  if (!rf) warn(`архів RÚIAN ${rs?.file} уже видалено — звірку адрес пропущено`);
  else if (fs.statSync(rf).size !== rs.size) warn(`${rs.file} змінився після побудови бази — звірку адрес пропущено`);
  else {
    const z = await openZip(rf);
    let rows = 0; let noCoord = 0; let missing = 0; let moved = 0; let maxOff = 0;
    try {
      const entry = z.names().find((n) => n === rs.entry || n.endsWith(`/${rs.entry}`)) ?? z.names().find((n) => n.endsWith('_OB_554782_ADR.csv'));
      await readCsv(await z.stream(entry), { delimiter: ';', encoding: 'windows-1250' }, (f, h) => {
        rows++;
        const Y = Number((f[h.get('Souřadnice Y')] ?? '').replace(',', '.')); const X = Number((f[h.get('Souřadnice X')] ?? '').replace(',', '.'));
        if (!Number.isFinite(Y) || !Number.isFinite(X) || Y === 0 || X === 0) { noCoord++; return; }
        const i = E.addressIndexByAdm(Number(f[h.get('Kód ADM')]));
        if (i < 0) { missing++; return; }
        const [lat, lon] = sjtskToWgs(Y, X);
        const off = haversine(lat, lon, B.aLat[i], B.aLon[i]);
        if (off > maxOff) maxOff = off;
        if (off > 0.5) moved++;
      });
    } finally { z.close(); }
    check(rows - noCoord === B.aAdm.length && noCoord === BJ.stats.addressesSkipped && !missing && !moved,
      `RÚIAN ${rs.entry}: ${rows} адресних місць Праги; ${noCoord} без координат не можна показати на карті, решта ${rows - noCoord} — у базі з тими самими координатами (відхилення ≤ ${maxOff.toFixed(2)} м)`,
      missing || moved ? `${missing} відсутні, ${moved} зміщені` : '');
  }

  const mf = findSrc(BJ.sources.momc?.file);
  if (!mf) warn('файл меж міських частин уже видалено — звірку пропущено');
  else {
    const gj = JSON.parse(fs.readFileSync(mf, 'utf8'));
    const kods = new Set(gj.features.map((f) => Number(f.properties.kod)));
    const mine = new Set(BJ.districts.map((d) => Number(d.kod)));
    check(gj.features.length === 57 && kods.size === mine.size && [...kods].every((k) => mine.has(k)),
      `межі ČÚZK: ${gj.features.length} міських частин, коди збігаються з рейтингом`);
  }
  const osm = BJ.sources.osm; const of = findSrc(osm?.file);
  if (!of) warn(`OSM ${osm?.file} уже видалено — пішохідна мережа бази ${BJ.id} залишається чинною`);
  else if (fs.statSync(of).size !== osm.size) {
    warn(`OSM ${osm.file} оновлено після побудови бази ${BJ.id}`, `нова база буде побудована автоматично, коли їй виповниться ${cfg.update.baseMaxAgeDays} днів`);
  } else {
    pass(`OSM ${osm.file} — той самий файл, з якого побудовано пішохідну мережу`,
      `${BJ.stats.vertices} вершин, ${BJ.stats.edges} ребер, ${BJ.stats.areaCrossings} переходів через площі`);
  }

  // calculation failure must never look like «no route»
  const E2 = Object.create(E); E2.cache = new Lru(2);
  E2.profile = (d, t) => { const p = E.profile(d, t); return { ...p, R: { ...p.R, idxStart: null } }; };
  const rx = rankAll(E2, QD);
  const wrong = rx.districts.filter((d) => d.errors > 0 && !d.ok && d.reason?.kind !== 'error');
  const csvX = exportCsv(E2, rx, { kind: 'districts' });
  const ui = fs.readFileSync(new URL('../public/js/route-html.js', import.meta.url), 'utf8');
  check(rx.summary.points.errors > 0 && rx.summary.stops.errors > 0 && !wrong.length && csvX.includes('chyba výpočtu') && !csvX.includes('bez spojení') && ui.includes('Помилка розрахунку'),
    'імітований збій рушія показано як «помилка розрахунку» у рейтингу, CSV і картці — не як «немає спроможних варіантів»',
    `${rx.summary.points.errors} точок, ${rx.summary.stops.errors} зупинок з помилкою${wrong.length ? `; ${wrong.length} міських частин з іншою причиною` : ''}`);
  const clean = rankAll(E, QD).summary;
  check(clean.points.errors === 0 && clean.stops.errors === 0, 'імітація не зачепила робочий рушій: звичайний розрахунок без помилок');
});

await section('5. Звірка з IDOS (прибуття до 08:00)', async () => {
  const refs = [
    [20261207, 73579394, 22, 1], [20261207, 22355421, 27, 1], [20261207, 22424792, 31, 1], [20261207, 22703829, 35, 1],
    [20261207, 78656036, 31, 2], [20261207, 25097296, 30, 1], [20261207, 22579559, 45, 2],
    [20261212, 25097296, 27, 1], [20261212, 22579559, 55, 2],
  ];
  if (T !== 28800) { warn(`еталонні маршрути IDOS записано для прибуття до 08:00 — при --time ${hhmm(T)} звірку пропущено`); return; }
  const usable = refs.filter(([d]) => inRange(d));
  if (!usable.length) { warn(`дати еталонних маршрутів (7. і 12. 12. 2026) поза періодом дії розкладу ${iso(E.validFrom)} – ${iso(E.validTo)} — звірку пропущено`); return; }
  const rows = []; const links = []; const verdicts = { pass: 0, warn: 0, fail: 0 };
  for (const [d, adm, im, it] of usable) {
    const r = E.route({ adm: String(adm) }, query({ date: iso(d) }));
    const j = r.main; const a = r.alt;
    let v;
    if (r.error || !j) v = ['warn', `немає маршруту в лімітах (${r.error ?? r.reason})`];
    else {
      const dm = j.minutes - im; const da = a ? a.minutes - im : null;
      const last = j.steps.at(-1);
      const egress = last?.type === 'walk' && last.purpose === 'egress' ? last.seconds : 0;
      const xfer = j.steps.filter((s) => s.type === 'transfer' && s.from !== s.to).sort((x, y) => y.seconds - x.seconds)[0];
      if ((j.transfers === it && Math.abs(dm) <= 5) || (a && a.transfers === it && Math.abs(da) <= 5)) v = ['pass', 'збігається'];
      else if (j.transfers < it && Math.abs(dm) <= 5) v = ['pass', 'той самий час з меншою кількістю пересадок'];
      else if (j.transfers < it && dm < -5 && egress >= 600) v = ['pass', `швидше завдяки ${Math.round(egress / 60)} хв пішки до клініки, яких IDOS не пропонує`];
      else if (j.transfers <= it && dm < -5 && xfer?.seconds >= 300) {
        v = ['warn', `швидше на ${-dm} хв завдяки пішому переходу ${Math.round(xfer.seconds / 60)} хв (${xfer.from} → ${xfer.to}), якого IDOS не пропонує`];
      } else v = ['warn', 'розбіжність без очевидної причини'];
      const issues = [j, a].filter(Boolean).flatMap((x) => journeyIssues(x, T, d));
      if (issues.length) v = ['fail', issues.join('; ')];
      links.push(`${r.origin.label}, ${dayLabel(d)}: ${j.idos}`);
    }
    verdicts[v[0]]++;
    rows.push([r.origin?.label ?? adm, dayLabel(d), `${im} хв, ${it} пер.`, fmtJ(j),
      a ? `${fmtJ(a)} (${a.why === 'fastest' ? 'найшвидше' : 'менше пересадок'})` : '—', j ? signed(j.minutes - im) : '—', `${ICON[v[0]]} ${v[1]}`]);
  }
  table(['Адреса', 'День', 'IDOS', 'Основний маршрут', 'Альтернатива', 'Δ хв', 'Висновок'], rows);
  line('Посилання для перевірки в IDOS (ті самі адреси, дата й прибуття до 08:00):');
  for (const l of links) line(`- ${l}`);
  line('');
  check(!verdicts.fail, `${usable.length} еталонних маршрутів: кроки, час виходу й прибуття узгоджені`);
  if (verdicts.warn) warn(`${verdicts.warn} із ${usable.length} маршрутів відрізняються від IDOS більш ніж на 5 хв — причина в таблиці; перевірте за посиланням вище`);
  else pass(`усі ${usable.length} маршрутів збігаються з IDOS (±5 хв) або відмінність пояснена режимом сортування чи довшим пішим відрізком`);
});

await section('6. Дата: будній і вихідний день, межі розкладу, експорт = екран', async () => {
  const rd = rankAll(E, QD);
  if (!W) warn('у періоді дії розкладу немає вихідного дня — порівняння пропущено');
  else {
    const QW = query({ date: iso(W) });
    const rw = rankAll(E, QW);
    let diff = 0;
    for (let s = 0; s < B.sAddr.length; s++) {
      if (rd.st.ok[s] !== rw.st.ok[s] || (rd.st.ok[s] && (rd.st.min[s] !== rw.st.min[s] || rd.st.tr[s] !== rw.st.tr[s]))) diff++;
    }
    table(['', dayLabel(D), dayLabel(W)], [
      ['Рейсів PID за день', appTrips(G, D).tpl, appTrips(G, W).tpl],
      ['Придатні адресні точки', rd.summary.points.suitable, rw.summary.points.suitable],
      ['Придатні зони', rd.zones.length, rw.zones.length],
      ['Міські частини з результатом', rd.summary.districts.withResult, rw.summary.districts.withResult],
      ['Придатні зупинки', rd.summary.stops.nodesSuitable, rw.summary.stops.nodesSuitable],
    ]);
    check(rd.summary.date === D && rw.summary.date === W && QD.key !== QW.key && diff > 0,
      `розрахунок використовує розклад обраного дня: у ${diff} із ${B.sAddr.length} точок вихідного дня інший результат`);
  }
  const at = (date) => E.query({ date, time: hhmm(T) });
  const feb = at('2027-02-01');
  check(feb.error === 'out_of_range' && feb.validFrom === E.validFrom && feb.validTo === E.validTo
    && at(iso(addDays(E.validTo, 1))).error === 'out_of_range' && at(iso(addDays(E.validFrom, -1))).error === 'out_of_range'
    && !at(iso(E.validTo)).error && !at(iso(E.validFrom)).error,
  `1. 2. 2027 і будь-яка дата поза ${iso(E.validFrom)} – ${iso(E.validTo)} отримують пояснення замість підставного розкладу; крайні дні періоду працюють`, feb.message);
  const errs = [at('2026-13-01'), at('7.12.2026'), E.query({ date: iso(D), time: '24:30' }), E.query({ date: iso(D), time: '8:75' })].map((x) => x.error);
  check(errs.join() === 'bad_date,bad_date,bad_time,bad_time', 'невірні дата чи час відхиляються з поясненням', errs.join(', '));
  check(QD.key.startsWith(`${E.id}|${D}|${T}|`), 'ключ кешу містить версію даних, дату, час і ліміти — після оновлення даних старі результати не повертаються', QD.key);

  const NAMES = { zones: 'Зони', districts: 'Міські частини', stops: 'Зупинки' };
  for (const kind of EXPORT_KINDS) {
    const list = kind === 'zones' ? rd.zones : kind === 'districts' ? rd.districts : rd.stops;
    const nameOf = (x) => String((kind === 'zones' ? x.part : x.name) ?? '');
    const probs = [];
    const csv = exportCsv(E, rd, { kind });
    const lines = csv.slice(1).split('\r\n');
    if (!csv.startsWith('\uFEFF') || lines.at(-1) !== '') probs.push('формат файлу (BOM, CRLF)');
    const rows = lines.slice(1, -1).map((l) => parseCsvLine(l, ';'));
    if (rows.length !== list.length) probs.push(`${rows.length} рядків замість ${list.length}`);
    rows.forEach((c, i) => {
      const x = list[i];
      if (!x) return;
      if (c[0] !== String(x.rank ?? '') || c[1] !== nameOf(x)) probs.push(`рядок ${i + 1}: «${c[0]}. ${c[1]}» ≠ «${x.rank}. ${nameOf(x)}»`);
      const tail = c.slice(-5);
      if (tail[0] !== iso(D) || tail[1] !== hhmm(T) || tail[2] !== String(QD.lim.maxMinutes) || tail[3] !== String(QD.lim.maxTransfers) || !tail[4]) {
        probs.push(`рядок ${i + 1}: параметри запиту ${tail.join(' ')}`);
      }
    });
    const txt = shortlistText(E, rd, { kind, limit: 15 }).split('\n');
    const items = txt.filter((l) => /^\d+\. /.test(l));
    const okList = kind === 'zones' ? rd.zones : list.filter((x) => x.ok);
    if (txt[0] !== 'Hledám bydlení v Praze s dojezdem MHD (PID) do práce.' || !txt.at(-1).startsWith('Jízdní řády PID (data.pid.cz), platné')) probs.push('шапка чи підпис короткого списку');
    if (items.length !== Math.min(15, okList.length)) probs.push(`у короткому списку ${items.length} пунктів замість ${Math.min(15, okList.length)}`);
    items.forEach((l, i) => { const x = okList[i]; if (x && !l.startsWith(`${x.rank}. ${nameOf(x)}`)) probs.push(`пункт «${l.slice(0, 50)}»`); });
    check(!probs.length, `${NAMES[kind]}: CSV (${rows.length} рядків) і короткий список чеською (${items.length}) — той самий порядок, номери й назви, що на екрані; файл ${exportFileName(kind, rd.query, 'csv')}`,
      probs.slice(0, 4).join('; '));
  }
});

await section('7. HTTP API на тимчасовому сервері', async () => {
  if (!opts.http) { note('пропущено (--no-http)'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'malo-verify-'));
  const cfg2 = loadConfig();
  cfg2.paths = { ...cfg.paths, data: tmp, current: path.join(tmp, 'current.json'), status: path.join(tmp, 'status.json'), cache: path.join(tmp, 'cache') };
  const setCurrent = (version) => fs.writeFileSync(cfg2.paths.current, JSON.stringify({ ...loadJson(cfg.paths.current, {}), version }));
  setCurrent(E.id);
  const app = createApp(cfg2, { updates: false, warm: false });
  try {
    await new Promise((res, rej) => { app.server.once('error', rej); app.server.listen(0, '127.0.0.1', res); });
    const port = app.server.address().port;
    const get = async (p, init) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, init);
      const buf = Buffer.from(await r.arrayBuffer());
      return { status: r.status, h: r.headers, buf, text: buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) };
    };
    const raw = (p, headers = {}) => new Promise((res, rej) => {
      const q = http.request({ host: '127.0.0.1', port, path: p, headers }, (r) => { r.resume(); r.on('end', () => res(r)); });
      q.on('error', rej); q.end();
    });
    const dq = `date=${iso(D)}&time=${encodeURIComponent(hhmm(T))}`;
    const rd = rankAll(E, QD);

    const meta = await get('/api/meta'); const mj = meta.status === 200 ? meta.json() : {};
    check(meta.h.get('x-data-version') === E.id && /no-store/.test(meta.h.get('cache-control') ?? '') && mj.version === E.id && mj.validTo === iso(E.validTo),
      '/api/meta: версія, період дії розкладу, заголовки x-data-version і no-store', `HTTP ${meta.status}`);
    const qr = await get(`/api/query?${dq}`); const qj = qr.status === 200 ? qr.json() : null;
    check(qj && qj.summary.version === E.id && qj.zones.length === rd.zones.length && qj.districts.length === 57 && qj.stops.length === rd.stops.length
      && qj.zones[0]?.id === rd.zones[0]?.id && !('st' in qj), '/api/query повертає той самий рейтинг, що й рушій', `HTTP ${qr.status}`);
    let noStreet = -1; for (let i = 0; i < B.aEdge.length && noStreet < 0; i++) if (B.aEdge[i] < 0) noStreet = B.aAdm[i];
    const cases = [
      ['GET /api/query?date=2027-02-01', () => get('/api/query?date=2027-02-01'), 422],
      ['GET /api/query?date=abc', () => get('/api/query?date=abc'), 400],
      ['GET /api/route?adm=21730652 (Ječná)', () => get(`/api/route?adm=21730652&${dq}`), 200],
      ['GET /api/route?adm=1', () => get(`/api/route?adm=1&${dq}`), 404],
      ...(noStreet >= 0 ? [[`GET /api/route?adm=${noStreet} (без мережі)`, () => get(`/api/route?adm=${noStreet}&${dq}`), 422]] : []),
      ['GET /api/export.csv?kind=x', () => get(`/api/export.csv?kind=x&${dq}`), 400],
      ['GET /api/nope', () => get('/api/nope'), 404],
      ['PUT /api/meta', () => get('/api/meta', { method: 'PUT' }), 405],
      ['GET /api/update', () => get('/api/update'), 405],
      ['POST /api/update без x-malo', () => get('/api/update', { method: 'POST' }), 403],
      ['POST /api/update (оновлення вимкнено)', () => get('/api/update', { method: 'POST', headers: { 'x-malo': '1' } }), 503],
      ['GET /', () => get('/'), 200],
      ['GET /js/route-html.js', () => get('/js/route-html.js'), 200],
    ];
    const rows = []; let bad = 0;
    for (const [what, fn, want] of cases) {
      const r = await fn();
      if (r.status !== want) bad++;
      rows.push([what, want, `${r.status === want ? '✓' : '✗'} ${r.status}`]);
      if (what.includes('2027')) {
        const j = r.json();
        if (j.error !== 'out_of_range' || j.validFrom !== iso(E.validFrom) || j.validTo !== iso(E.validTo)) { bad++; rows.push(['— тіло відповіді', 'out_of_range з періодом', JSON.stringify(j).slice(0, 80)]); }
      }
      if (what.includes('Ječná') && r.status === 200 && r.json().main?.kind !== 'walk') { bad++; rows.push(['— маршрут', 'пішки', r.json().main?.kind]); }
    }
    for (const p of ['/..%2f..%2fpackage.json', '/../config.json', '/%2e%2e/%2e%2e/package.json', '/js/..%5c..%5cpackage.json']) {
      const r = await raw(p);
      if (r.statusCode < 400 || r.statusCode >= 500) bad++;
      rows.push([`GET ${p} (вихід за межі public/)`, '4xx', `${r.statusCode >= 400 && r.statusCode < 500 ? '✓' : '✗'} ${r.statusCode}`]);
    }
    const gz = await raw(`/api/query?${dq}`, { 'accept-encoding': 'gzip' });
    if (gz.headers['content-encoding'] !== 'gzip') bad++;
    rows.push(['GET /api/query з accept-encoding: gzip', 'gzip', `${gz.headers['content-encoding'] === 'gzip' ? '✓' : '✗'} ${gz.headers['content-encoding'] ?? 'без стиснення'}`]);
    table(['Запит', 'Очікується', 'Отримано'], rows);
    check(!bad, 'коди відповідей і захист статичних файлів', bad ? `${bad} розбіжностей` : '');

    let same = true;
    for (const kind of EXPORT_KINDS) {
      const c = await get(`/api/export.csv?kind=${kind}&${dq}`);
      const fn = exportFileName(kind, rd.query, 'csv');
      if (c.status !== 200 || !/text\/csv/.test(c.h.get('content-type') ?? '') || c.h.get('content-disposition') !== `attachment; filename="${fn}"`
        || !c.buf.equals(Buffer.from(exportCsv(E, rd, { kind }), 'utf8'))) same = false;
    }
    const sl = await get(`/api/shortlist?kind=districts&limit=5&${dq}`);
    if (sl.text !== shortlistText(E, rd, { kind: 'districts', limit: 5 })) same = false;
    const se = await get(`/api/search?q=${encodeURIComponent('Kateřinská 487')}`);
    const found = se.status === 200 && se.json().some((x) => x.adm === cfg.clinic.admCode);
    check(same && found, 'завантаження CSV і короткого списку через API побайтово збігаються з розрахунком; пошук адреси знаходить клініку');

    const newId = `${E.id}/.`;
    setCurrent(newId);
    await app.reload();
    const m2 = await get('/api/meta'); const q2 = await get(`/api/query?${dq}`);
    check(m2.h.get('x-data-version') === newId && m2.json().version === newId && q2.h.get('x-data-version') === newId && q2.json().summary.version === newId,
      'після зміни активної версії сервер перемикається без перезапуску: нова версія в заголовках і результатах');
    const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    check(appJs.includes('x-data-version') && appJs.includes('noteVersion'), 'інтерфейс стежить за заголовком x-data-version і пропонує перерахувати результати після оновлення даних');
  } finally {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

line('');
line('## Підсумок');
line('');
line(`✓ ${counts.pass} · ⚠ ${counts.warn} · ✗ ${counts.fail} — ${((Date.now() - t00) / 1000).toFixed(0)} с`);
const outFile = opts.out ? path.resolve(opts.out) : path.join(cfg.paths.data, 'verify', `${E.id}.md`);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${report.join('\n')}\n`);
console.log(`\nЗвіт: ${outFile}`);
process.exit(counts.fail ? 1 : 0);
