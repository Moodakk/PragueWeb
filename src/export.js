import { czDate, intToIso } from './util/time.js';
import { csvCell } from './util/csv.js';

/**
 * Czech shortlist and CSV for a realtor. Both are built from the same ranking result the screen shows,
 * so order, filters and minutes match the list in the app.
 */

export const EXPORT_KINDS = ['zones', 'districts', 'stops'];

const SORT_CZ = {
  transfers: 'nejméně přestupů, potom nejkratší čas',
  fastest: 'nejkratší čas, potom nejméně přestupů',
};

/** Czech decimal number (medians can end with ,5). */
export const czNum = (v) => (v === null || v === undefined ? '' : String(v).replace('.', ','));

export function czTransfers(n) {
  if (n === null || n === undefined) return '';
  const v = czNum(n);
  if (!Number.isInteger(n)) return `${v} přestupu`;
  if (n === 1) return '1 přestup';
  if (n >= 2 && n <= 4) return `${n} přestupy`;
  return `${n} přestupů`;
}

export function czReason(r) {
  if (!r) return '';
  switch (r.kind) {
    case 'minutes': return `nejrychlejší spojení ${r.minutes} min (${czTransfers(r.transfers)})`;
    case 'transfers': return `spojení v časovém limitu vyžaduje ${czTransfers(r.transfers)} (${r.minutes} min)`;
    case 'no_route': return 'v daném čase bez spojení';
    case 'no_service': return 'v daném čase bez odjezdů';
    case 'no_points': return 'bez adresních bodů';
    case 'error': return 'chyba výpočtu';
    default: return r.kind;
  }
}

const mapLink = (lat, lon) => `https://mapy.cz/zakladni?x=${lon}&y=${lat}&z=16`;

function stopsText(stops) {
  return stops.map((s) => (s.name ? `${s.name}${s.lines.length ? ` (${s.lines.join(', ')})` : ''}` : 'pěšky')).join(', ');
}

function queryLines(cfg, q) {
  return [
    `Cíl: ${cfg.clinic.name}, ${cfg.clinic.address}.`,
    `Příjezd nejpozději v ${q.time}, ${czDate(q.date)}; nejvýše ${q.maxMinutes} min ode dveří ke dveřím, nejvýše ${czTransfers(q.maxTransfers)}; řazení: ${SORT_CZ[q.sort]}.`,
  ];
}

export function exportFileName(kind, q, ext) {
  const name = { zones: 'zony', districts: 'mestske-casti', stops: 'zastavky' }[kind];
  return `malo-${name}-${intToIso(q.date)}-${q.time.replace(':', '')}-${q.maxMinutes}min-${q.maxTransfers}p-${q.sort}.${ext}`;
}

/** Short Czech text for copying (only places that meet both limits, in screen order). */
export function shortlistText(E, res, { kind = 'zones', limit = 15 } = {}) {
  const q = res.query;
  const n = Math.max(1, Math.min(100, Number(limit) || 15));
  const out = ['Hledám bydlení v Praze s dojezdem MHD (PID) do práce.', ...queryLines(E.cfg, q), ''];
  if (kind === 'districts') {
    const list = res.districts.filter((d) => d.ok).slice(0, n);
    out.push('Vhodné městské části:');
    for (const d of list) {
      out.push(`${d.rank}. ${d.name} – ${Math.round(d.share * 100)} % ověřených adres v limitu; obvykle ${czNum(d.medMinutes)} min, ${czTransfers(d.medTransfers)}`
        + `${d.stops.length ? `; zastávky: ${stopsText(d.stops.slice(0, 3))}` : ''}`);
    }
    if (!list.length) out.push('(žádná městská část nesplňuje limity)');
  } else if (kind === 'stops') {
    const list = res.stops.filter((s) => s.ok).slice(0, n);
    out.push('Vhodné zastávky (bydlení v pěší dostupnosti; čas od zastávky ke dveřím kliniky):');
    for (const s of list) {
      out.push(`${s.rank}. ${s.name}${s.district ? ` (${s.district})` : ''} – ${s.minutes} min, ${czTransfers(s.transfers)}`
        + `${s.walkOnly ? ', pěšky' : s.line ? `, linka ${s.line}` : ''}`);
    }
    if (!list.length) out.push('(žádná zastávka nesplňuje limity)');
  } else {
    const list = res.zones.slice(0, n);
    out.push('Vhodné lokality (zóny 400 × 400 m):');
    for (const z of list) {
      const place = [z.part, z.district && z.district !== z.part ? z.district : null].filter(Boolean).join(', ');
      const range = z.minMinutes !== z.maxMinutes ? ` (${z.minMinutes}–${z.maxMinutes} min)` : '';
      out.push(`${z.rank}. ${place}${z.streets.length ? ` – ulice ${z.streets.join(', ')}` : ''} – obvykle ${czNum(z.medMinutes)} min${range}, ${czTransfers(z.medTransfers)}`
        + `${z.stops.length ? `; ${stopsText(z.stops.slice(0, 2))}` : ''}`);
    }
    if (!list.length) out.push('(žádná zóna nesplňuje limity)');
    out.push('', 'Časy platí pro ověřené adresy v zóně; konkrétní dům může mít jinou dobu cesty – pošlete mi prosím přesnou adresu, ověřím ji.');
  }
  out.push('', `Jízdní řády PID (data.pid.cz), platné ${czDate(E.validFrom)} – ${czDate(E.validTo)}; plánované časy bez zpoždění.`);
  return out.join('\n');
}

function csv(rows) {
  return `\uFEFF${rows.map((r) => r.map((v) => csvCell(v, ';')).join(';')).join('\r\n')}\r\n`;
}

/** Full list of one tab as CSV (UTF-8 with BOM, ';' separated, Czech headers), rows in screen order. */
export function exportCsv(E, res, { kind = 'zones' } = {}) {
  const q = res.query;
  const tail = [intToIso(q.date), q.time, q.maxMinutes, q.maxTransfers, SORT_CZ[q.sort]];
  const tailHead = ['Datum', 'Příjezd do', 'Limit (min)', 'Limit přestupů', 'Řazení'];
  if (kind === 'districts') {
    return csv([
      ['Pořadí', 'Městská část', 'Správní obvod', 'Vyhovuje', 'Vyhovujících adres', 'Ověřených adres', 'Podíl (%)', 'Typický čas (min)',
        'Nejkratší (min)', 'Nejdelší (min)', 'Typický počet přestupů', 'Vhodných zón', 'Zastávky', 'Důvod', 'Chyby výpočtu', ...tailHead],
      ...res.districts.map((d) => [
        d.rank, d.name, d.obvod, d.ok ? 'ano' : 'ne', d.ok, d.points, czNum(Math.round(d.share * 1000) / 10), czNum(d.medMinutes),
        d.minMinutes, d.maxMinutes, czNum(d.medTransfers), d.zoneCount, stopsText(d.stops), czReason(d.reason), d.errors, ...tail,
      ]),
    ]);
  }
  if (kind === 'stops') {
    return csv([
      ['Pořadí', 'Zastávka', 'Městská část', 'Linky v zastávce', 'Vyhovuje', 'Čas ze zastávky (min)', 'Přestupy', 'Odchod', 'Příjezd',
        'Nástup', 'První linka', 'Jen pěšky', 'Důvod', 'Zeměpisná šířka', 'Zeměpisná délka', 'Mapa', ...tailHead],
      ...res.stops.map((s) => [
        s.rank ?? '', s.name, s.district, s.lines.join(', '), s.ok ? 'ano' : 'ne', s.ok ? s.minutes : '', s.ok ? s.transfers : '',
        s.ok ? s.dep : '', s.ok ? s.arr : '',
        s.ok ? s.boarding ?? '' : '', s.ok ? s.line ?? '' : '', s.ok ? (s.walkOnly ? 'ano' : 'ne') : '',
        s.ok ? '' : s.error ? 'chyba výpočtu' : czReason(s.reason), czNum(s.lat), czNum(s.lon), mapLink(s.lat, s.lon), ...tail,
      ]),
    ]);
  }
  return csv([
    ['Pořadí', 'Část obce', 'Městská část', 'Ulice', 'Typický čas (min)', 'Nejkratší (min)', 'Nejdelší (min)', 'Typický počet přestupů',
      'Vyhovujících adres', 'Ověřených adres', 'Podíl (%)', 'Zastávky', 'Zeměpisná šířka', 'Zeměpisná délka', 'Mapa', ...tailHead],
    ...res.zones.map((z) => [
      z.rank, z.part, z.district, z.streets.join(', '), czNum(z.medMinutes), z.minMinutes, z.maxMinutes, czNum(z.medTransfers),
      z.ok, z.points, czNum(Math.round(z.share * 1000) / 10), stopsText(z.stops), czNum(z.lat), czNum(z.lon), mapLink(z.lat, z.lon), ...tail,
    ]),
  ]);
}
