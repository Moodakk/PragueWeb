import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STRINGS } from '../public/js/strings.js';
import { setLang, T, Tn } from '../public/js/i18n.js';
import { trTxt, trWith, upToTr, addrWord, minTxt, dayTxt } from '../public/js/format.js';

const read = (f) => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
const CODE = ['app.js', 'js/format.js', 'js/route-html.js'];
const KEYS = new Map(STRINGS.map((row) => [row[0], row]));
const placeholders = (s) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1].toLowerCase()));

function usedKeys() {
  const keys = new Set();
  for (const f of CODE) {
    const src = read(f);
    for (const m of src.matchAll(/\bT\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(m[1]);
    for (const m of src.matchAll(/\bTn\([^,]+,\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(m[1]);
  }
  const html = read('index.html');
  for (const m of html.matchAll(/>([^<>]*[\u0400-\u04FF][^<>]*)</g)) keys.add(m[1].trim());
  for (const m of html.matchAll(/(?:placeholder|title|aria-label)="([^"]*[\u0400-\u04FF][^"]*)"/g)) keys.add(m[1]);
  return keys;
}

test('every interface text has a Czech and an English translation', () => {
  const missing = [...usedKeys()].filter((k) => !KEYS.has(k));
  assert.deepEqual(missing, [], 'add these rows to public/js/strings.js');
  assert.equal(KEYS.size, STRINGS.length, 'no duplicate keys');
  for (const [uk, ...tr] of STRINGS) {
    for (const t of tr) {
      assert.ok(t && !/[\u0400-\u04FF]/.test(t), `translation of «${uk}»`);
      for (const p of placeholders(t)) assert.ok(placeholders(uk).has(p), `{${p}} of «${t}» is not in the key`); // {Fits}/{fits}: same value, sentence case
    }
    if (uk.includes('|')) {
      assert.equal(uk.split('|').length, 3, uk);
      assert.ok(tr[0].split('|').length >= 3, tr[0]);
      assert.equal(tr[1].split('|').length, 2, tr[1]);
    }
  }
});

test('no Ukrainian text in the interface code outside T()', () => {
  const strip = (l) => l.replace(/\bTn?\((?:[^,()']*,\s*)?'(?:[^'\\]|\\.)*'/g, '').replace(/\/\/.*$/, '').replace(/^\s*\/?\*.*$/, '');
  for (const f of CODE) {
    const left = read(f).split('\n').map((l, i) => `${f}:${i + 1}: ${l.trim()}`).filter((l) => /[\u0400-\u04FF]/.test(strip(l.replace(/^[^ ]+ /, ''))));
    assert.deepEqual(left, [], 'wrap these texts in T()');
  }
});

test('Czech and English plurals, cases and formats', () => {
  try {
    setLang('cs');
    assert.deepEqual([1, 2, 4, 5, 21].map(trTxt), ['1\u00a0přestup', '2\u00a0přestupy', '4\u00a0přestupy', '5\u00a0přestupů', '21\u00a0přestupů']);
    assert.equal(trTxt(1.5), '1,5\u00a0přestupu');
    assert.equal(trWith(1), 's 1\u00a0přestupem');
    assert.equal(upToTr(2), 'nejvýše 2 přestupy');
    assert.equal(`3 z 5 ${addrWord(5)}`, '3 z 5 adres');
    assert.equal(minTxt(42), '42\u00a0min');
    assert.match(dayTxt('2026-12-07'), /prosince/);
    assert.equal(T('Найшвидше'), 'Nejrychleji');
    setLang('en');
    assert.deepEqual([0, 1, 2].map(trTxt), ['no transfers', '1\u00a0transfer', '2\u00a0transfers']);
    assert.equal(trWith(2), 'with 2\u00a0transfers');
    assert.equal(`1 of 1 ${addrWord(1)}`, '1 of 1 address');
    assert.equal(Tn(21, 'зупинка|зупинки|зупинок'), 'stops');
    assert.match(dayTxt('2026-12-07'), /December/);
    assert.equal(T('Не знайдено жодного маршруту, що встигає до {time}.', { time: '08:00' }), 'No route arrives by 08:00.');
  } finally {
    setLang('uk');
  }
  assert.equal(trTxt(2), '2\u00a0пересадки');
});
