import { test } from 'node:test';
import assert from 'node:assert/strict';
import { czNum, czTransfers, czReason, exportFileName, shortlistText, exportCsv } from '../src/export.js';
import { parseCsvLine } from '../src/util/csv.js';

const E = {
  cfg: { clinic: { name: 'MALO CLINIC Prague', address: 'Kateřinská 487/18, 120 00 Praha 2' } },
  validFrom: 20261204, validTo: 20261217,
};
const query = { date: 20261207, time: '08:00', maxMinutes: 60, maxTransfers: 2, sort: 'transfers' };
const stop = (name, lines) => ({ name, lines });
const res = {
  query,
  zones: [
    { rank: 1, part: 'Vinohrady', district: 'Praha 2', streets: ['Slezská', 'Budečská'], medMinutes: 14.5, minMinutes: 12, maxMinutes: 17,
      medTransfers: 0, ok: 9, points: 10, share: 0.9, stops: [stop('Náměstí Míru', ['A', '4']), stop('Jana Masaryka', [])], lat: 50.0752, lon: 14.4378 },
    { rank: 2, part: 'Nusle', district: 'Praha 4', streets: ['Na "Pankráci"; dvůr'], medMinutes: 22, minMinutes: 22, maxMinutes: 22,
      medTransfers: 1, ok: 1, points: 1, share: 1, stops: [], lat: 50.06, lon: 14.43 },
  ],
  districts: [
    { rank: 1, name: 'Praha 2', obvod: 'Praha 2', ok: 120, points: 121, share: 120 / 121, medMinutes: 15, minMinutes: 4, maxMinutes: 31,
      medTransfers: 0.5, zoneCount: 12, stops: [stop('I. P. Pavlova', ['C', '22'])], reason: null, errors: 0 },
    { rank: 2, name: 'Praha-Kolovraty', obvod: 'Praha 22', ok: 0, points: 40, share: 0, medMinutes: null, minMinutes: null, maxMinutes: null,
      medTransfers: null, zoneCount: 0, stops: [], reason: { kind: 'transfers', minutes: 54, transfers: 3 }, errors: 0 },
  ],
  stops: [
    { rank: 1, name: 'Botanická zahrada', district: 'Praha 2', lines: ['18', '24'], ok: true, minutes: 9, transfers: 0, dep: '07:49',
      arr: '07:58', boarding: '07:51', line: '24', walkOnly: false, lat: 50.0712, lon: 14.4226 },
    { name: 'Kolovraty', district: 'Praha-Kolovraty', lines: ['S9'], ok: false, reason: { kind: 'minutes', minutes: 61, transfers: 0 },
      lat: 50.0163, lon: 14.6297 },
    { name: 'Lipany', district: 'Praha-Kolovraty', lines: ['226'], ok: false, error: true, lat: 50.01, lon: 14.62 },
  ],
};

test('Czech number words and reasons', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 1.5, null].map(czTransfers), ['0 přestupů', '1 přestup', '2 přestupy', '4 přestupy', '5 přestupů', '1,5 přestupu', '']);
  assert.equal(czNum(14.5), '14,5');
  assert.equal(czReason({ kind: 'minutes', minutes: 61, transfers: 0 }), 'nejrychlejší spojení 61 min (0 přestupů)');
  assert.equal(czReason({ kind: 'transfers', minutes: 40, transfers: 1 }), 'spojení v časovém limitu vyžaduje 1 přestup (40 min)');
  assert.equal(czReason({ kind: 'no_route' }), 'v daném čase bez spojení');
  assert.equal(czReason(null), '');
});

test('file names describe the query', () => {
  assert.equal(exportFileName('districts', query, 'csv'), 'malo-mestske-casti-2026-12-07-0800-60min-2p-transfers.csv');
  assert.equal(exportFileName('stops', { ...query, sort: 'fastest', maxTransfers: 0, time: '07:30' }, 'txt'),
    'malo-zastavky-2026-12-07-0730-60min-0p-fastest.txt');
});

const table = (text) => text.slice(1).split('\r\n').slice(0, -1).map((l) => parseCsvLine(l, ';'));

test('zones CSV: BOM, CRLF, Czech decimals, quoting and the query in every row', () => {
  const text = exportCsv(E, res, { kind: 'zones' });
  assert.ok(text.startsWith('\uFEFFPořadí;Část obce;'));
  assert.ok(text.endsWith('\r\n'));
  const [head, ...rows] = table(text);
  assert.equal(rows.length, 2);
  for (const r of rows) assert.equal(r.length, head.length);
  const row = (i) => Object.fromEntries(head.map((h, k) => [h, rows[i][k]]));
  assert.deepEqual(
    [row(0)['Typický čas (min)'], row(0)['Podíl (%)'], row(0)['Zastávky'], row(0)['Zeměpisná šířka'], row(0)['Mapa']],
    ['14,5', '90', 'Náměstí Míru (A, 4), Jana Masaryka', '50,0752', 'https://mapy.cz/zakladni?x=14.4378&y=50.0752&z=16'],
  );
  assert.equal(row(1)['Ulice'], 'Na "Pankráci"; dvůr');
  assert.deepEqual([row(1)['Datum'], row(1)['Příjezd do'], row(1)['Limit (min)'], row(1)['Limit přestupů'], row(1)['Řazení']],
    ['2026-12-07', '08:00', '60', '2', 'nejméně přestupů, potom nejkratší čas']);
});

test('stops CSV: unsuitable stops keep their row with the reason and no times', () => {
  const [head, ...rows] = table(exportCsv(E, res, { kind: 'stops' }));
  const col = (name) => rows.map((r) => r[head.indexOf(name)]);
  assert.deepEqual(col('Vyhovuje'), ['ano', 'ne', 'ne']);
  assert.deepEqual(col('Čas ze zastávky (min)'), ['9', '', '']);
  assert.deepEqual(col('Důvod'), ['', 'nejrychlejší spojení 61 min (0 přestupů)', 'chyba výpočtu']);
  assert.deepEqual(col('Pořadí'), ['1', '', '']);
});

test('shortlist lists only suitable places in screen order, with the query and validity', () => {
  const lines = shortlistText(E, res, { kind: 'districts' }).split('\n');
  assert.ok(lines.includes('Cíl: MALO CLINIC Prague, Kateřinská 487/18, 120 00 Praha 2.'));
  assert.ok(lines.some((l) => l.startsWith('Příjezd nejpozději v 08:00, pondělí 7. 12. 2026; nejvýše 60 min')));
  const items = lines.filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(items, ['1. Praha 2 – 99 % ověřených adres v limitu; obvykle 15 min, 0,5 přestupu; zastávky: I. P. Pavlova (C, 22)']);
  assert.equal(lines.at(-1), 'Jízdní řády PID (data.pid.cz), platné pátek 4. 12. 2026 – čtvrtek 17. 12. 2026; plánované časy bez zpoždění.');

  const zones = shortlistText(E, res, { kind: 'zones', limit: 1 }).split('\n').filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(zones, ['1. Vinohrady, Praha 2 – ulice Slezská, Budečská – obvykle 14,5 min (12–17 min), 0 přestupů; Náměstí Míru (A, 4), Jana Masaryka']);
  assert.ok(shortlistText(E, { ...res, stops: res.stops.slice(1) }, { kind: 'stops' }).includes('(žádná zastávka nesplňuje limity)'));
});
