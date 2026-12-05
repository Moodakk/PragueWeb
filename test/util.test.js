import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  ymdToInt, addDays, daysBetween, weekday, parseTime, hhmm, zonedNow, defaultQueryDate, czDate, uaDate,
} from '../src/util/time.js';
import { parseCsvLine, readCsv, csvCell } from '../src/util/csv.js';
import { searchKey } from '../src/util/text.js';

test('search keys: diacritics and punctuation dropped, initials also joined', () => {
  assert.equal(searchKey('Žitná 563/12, Nové Město'), ' zitna 563 12 nove mesto ');
  assert.equal(searchKey('I. P. Pavlova'), ' i p pavlova  ip pavlova ');
  assert.equal(searchKey('náměstí I.P. Pavlova 1787/1'), ' namesti i p pavlova 1787 1  namesti ip pavlova 1787 1 ');
  assert.equal(searchKey('T. G. Masaryka a 5. května'), ' t g masaryka a 5 kvetna  tg masaryka a 5 kvetna ');
  assert.equal(searchKey('U Kříže'), ' u krize ');
  assert.equal(searchKey('K. Čapka 1'), ' k capka 1 ');
});

test('dates: ISO and compact input, impossible days rejected', () => {
  assert.equal(ymdToInt('2026-12-07'), 20261207);
  assert.equal(ymdToInt('20261207'), 20261207);
  assert.equal(ymdToInt('2028-02-29'), 20280229);
  for (const bad of ['2026-02-29', '2026-13-01', '2026-12-32', '7.12.2026', '']) assert.equal(ymdToInt(bad), null, bad);
});

test('date arithmetic crosses months, years and DST changes', () => {
  assert.equal(addDays(20261231, 1), 20270101);
  assert.equal(addDays(20270301, -1), 20270228);
  assert.equal(addDays(20270327, 2), 20270329);
  assert.equal(daysBetween(20261204, 20261217), 13);
  assert.equal(weekday(20261207), 0);
  assert.equal(weekday(20261213), 6);
  assert.equal(czDate(20261207), 'pondělí 7. 12. 2026');
  assert.equal(uaDate(20261212), 'субота, 12.12.2026');
});

test('times: GTFS times past midnight are kept, invalid minutes rejected', () => {
  assert.equal(parseTime('08:00'), 28800);
  assert.equal(parseTime('7:59:30'), 28770);
  assert.equal(parseTime('25:10:00'), 90600);
  for (const bad of ['8:75', '08:00:61', 'abc', '']) assert.equal(parseTime(bad), null, bad);
  assert.equal(hhmm(28859), '08:00');
  assert.equal(hhmm(90600), '01:10');
});

test('Prague local time follows CET and CEST', () => {
  assert.deepEqual(zonedNow('Europe/Prague', new Date('2026-12-05T23:30:00Z')), { date: 20261206, seconds: 1800 });
  assert.deepEqual(zonedNow('Europe/Prague', new Date('2027-07-01T22:30:00Z')), { date: 20270702, seconds: 1800 });
});

test('default date: the next working day whose arrival time is still ahead', () => {
  const at = (date, h) => ({ date, seconds: h * 3600 });
  assert.equal(defaultQueryDate(20261204, 20261217, 28800, at(20261205, 10)), 20261207);
  assert.equal(defaultQueryDate(20261204, 20261217, 28800, at(20261207, 7)), 20261207);
  assert.equal(defaultQueryDate(20261204, 20261217, 28800, at(20261207, 9)), 20261208);
  assert.equal(defaultQueryDate(20261204, 20261217, 28800, at(20270201, 9)), 20261204);
});

test('CSV lines: quoted separators, doubled quotes and empty fields', () => {
  assert.deepEqual(parseCsvLine('a,"b,""c""",d'), ['a', 'b,"c"', 'd']);
  assert.deepEqual(parseCsvLine('a;"b";', ';'), ['a', 'b', '']);
  assert.deepEqual(parseCsvLine('a;b;', ';'), ['a', 'b', '']);
});

test('CSV cells are quoted only when needed', () => {
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(12.5), '12.5');
  assert.equal(csvCell('Vinohrady'), 'Vinohrady');
  assert.equal(csvCell('a;b'), '"a;b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
});

const rowsOf = async (chunks, opts) => {
  const rows = [];
  const header = await readCsv(Readable.from(chunks), opts, (f, h) => rows.push(Object.fromEntries([...h].map(([k, i]) => [k, f[i]]))));
  return { header: [...header.keys()], rows };
};

test('CSV stream: BOM, CRLF, quoted newline, blank line, no final newline, chunks split inside characters', async () => {
  const text = '\uFEFFid;name;note\r\n1;Řevnice;"line1\r\nline2"\r\n\r\n2;"Na ""Kopci""";x\r\n3;Žižkov;';
  const bytes = [...Buffer.from(text, 'utf8')].map((b) => Buffer.from([b]));
  const { header, rows } = await rowsOf(bytes, { delimiter: ';' });
  assert.deepEqual(header, ['id', 'name', 'note']);
  assert.deepEqual(rows, [
    { id: '1', name: 'Řevnice', note: 'line1\nline2' },
    { id: '2', name: 'Na "Kopci"', note: 'x' },
    { id: '3', name: 'Žižkov', note: '' },
  ]);
});

test('CSV stream: Windows-1250 (RÚIAN export encoding)', async () => {
  const bytes = Buffer.concat([Buffer.from('obec;ulice\n'), Buffer.from([0x50, 0x72, 0x61, 0x68, 0x61, 0x3b, 0x8e, 0x69, 0x9e, 0x6b, 0x6f, 0x76, 0x73, 0x6b, 0xe1])]);
  const { rows } = await rowsOf([bytes], { delimiter: ';', encoding: 'windows-1250' });
  assert.deepEqual(rows, [{ obec: 'Praha', ulice: 'Žižkovská' }]);
});
