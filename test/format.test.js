import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NBSP, esc, pl, trTxt, trWith, addrWord, meters, dur, pct, validIso, validTime, isHoliday, isWeekend, fold, foldKey, matchFolded,
  RAMP, rampIndex, rampTicks,
} from '../public/js/format.js';

test('Ukrainian plural forms', () => {
  const forms = (n) => pl(n, 'пересадка', 'пересадки', 'пересадок');
  assert.deepEqual([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map(forms), [
    'пересадка', 'пересадки', 'пересадки', 'пересадок', 'пересадок', 'пересадок', 'пересадок',
    'пересадка', 'пересадки', 'пересадок', 'пересадка', 'пересадок',
  ]);
  assert.equal(forms(1.5), 'пересадки');
  assert.equal(trTxt(0), 'без пересадок');
  assert.equal(trTxt(2), `2${NBSP}пересадки`);
  assert.equal(trWith(1), `з 1${NBSP}пересадкою`);
  assert.equal(`3 з 5 ${addrWord(5)}`, '3 з 5 адрес');
  assert.equal(`1 з 1 ${addrWord(1)}`, '1 з 1 адреси');
});

test('distances, durations and shares', () => {
  assert.equal(meters(4), `4${NBSP}м`);
  assert.equal(meters(123), `120${NBSP}м`);
  assert.equal(meters(1250), `1,3${NBSP}км`);
  assert.equal(dur(45), `45${NBSP}с`);
  assert.equal(dur(90), `2${NBSP}хв`);
  assert.match(pct(0.999), /^99\D/, 'never 100 % for a partial share');
  assert.match(pct(0.001), /^1\D/, 'never 0 % for a non-empty share');
  assert.match(pct(1), /^100\D/);
});

test('date and time inputs', () => {
  assert.ok(validIso('2026-12-07'));
  assert.ok(validIso('2028-02-29'));
  for (const bad of ['2026-02-29', '2026-12-7', '7.12.2026', '', undefined]) assert.ok(!validIso(bad), String(bad));
  assert.ok(validTime('08:00') && validTime('23:59'));
  for (const bad of ['8:00', '24:00', '08:60', '']) assert.ok(!validTime(bad), bad);
});

test('Czech public holidays, including Easter', () => {
  for (const d of ['2026-12-24', '2026-12-26', '2027-01-01', '2026-04-03', '2026-04-06', '2027-03-26', '2027-03-29']) assert.ok(isHoliday(d), d);
  for (const d of ['2026-12-07', '2026-12-23', '2027-03-28', '2027-03-30']) assert.ok(!isHoliday(d), d);
  assert.ok(isWeekend('2026-12-12') && !isWeekend('2026-12-11'));
});

test('search ignores diacritics and case, words must match from their start', () => {
  const text = fold('Náměstí Bratří Synků 12/3');
  assert.equal(text, 'namesti bratri synku 12 3');
  assert.ok(matchFolded(text, 'NAM bratř'));
  assert.ok(matchFolded(text, ''));
  assert.ok(!matchFolded(text, 'ratri'));
  const stop = foldKey('I. P. Pavlova');
  assert.ok(matchFolded(stop, 'IP Pavlova') && matchFolded(stop, 'i. p. pav') && !matchFolded(stop, 'pp'));
  assert.equal(foldKey('Žitná'), 'zitna');
});

test('HTML escaping', () => {
  assert.equal(esc(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  assert.equal(esc(null), '');
});

test('map colours agree with the legend for every limit', () => {
  assert.deepEqual(rampTicks(60), ['≤15', '24', '33', '42', '48', '54', '60']);
  for (let max = 5; max <= 90; max++) {
    const bounds = rampTicks(max).map((t) => Number(t.replace('≤', '')));
    assert.equal(bounds.length, RAMP.length);
    for (let m = 1; m <= max * 2; m++) {
      const minutes = m / 2;
      const legend = bounds.findIndex((b) => minutes <= b);
      assert.equal(rampIndex(minutes, max), legend, `${minutes} min of ${max}`);
    }
  }
  assert.equal(rampIndex(75, 60), RAMP.length - 1);
});
