import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLimits, routeCost, Pick, compareRoutes, evaluateOrigin, closestOrigin, splitMinutes, displayTimes,
} from '../src/engine/evaluate.js';
import { closestReason } from '../src/engine/ranking.js';

const T = 8 * 3600;
const cfg = {
  defaults: { maxMinutes: 60, maxTransfers: 2, sort: 'transfers' },
  limits: { maxMinutesUpperBound: 90, maxTransfersUpperBound: 2 },
  boardingBufferSeconds: 120,
};
const lim = normalizeLimits(cfg);
const STOP = Int32Array.from([0]);

/**
 * RAPTOR result of one stop with K vehicle levels: `start` are the idxStart offsets, entries are listed in index order
 * (arrival at the clinic, boarding time at the stop, walking after boarding, vehicles used).
 */
const raptor = (K, start, entries) => ({
  K, T,
  idxStart: Int32Array.from(start),
  idxEntry: Int32Array.from(entries.map((_, i) => i)),
  bAlpha: entries.map((e) => e[0]), bTime: entries.map((e) => e[1]), bWalk: entries.map((e) => e[2]), bVeh: entries.map((e) => e[3]),
});
const direct = (board) => raptor(1, [0, 1], [[T, board, 0, 1]]);

test('spec example: 7 min walk + 2 min buffer + tram, transfer, metro, 5 min walk = 45 min, leave 07:15', () => {
  const R = raptor(2, [0, 0, 1], [[T, 7 * 3600 + 24 * 60, 480, 2]]);
  const p = evaluateOrigin(R, STOP, [420], 0, 1, Infinity, lim).transfers;
  assert.deepEqual({ seconds: p.seconds, minutes: p.minutes, transfers: p.transfers, walk: p.walk, leave: p.leave, arrive: p.arrive },
    { seconds: 2700, minutes: 45, transfers: 1, walk: 900, leave: 7 * 3600 + 15 * 60, arrive: T });
  assert.deepEqual(displayTimes(p.leave, p.seconds, T), { minutes: 45, leave: 26100, arrive: T, early: 0 });
  assert.deepEqual(splitMinutes([900, 360, 1440], 45), [15, 6, 24]);
});

test('60:00 door to door passes the 60 min limit, 60:01 is filtered and explained', () => {
  const at60 = evaluateOrigin(direct(T - 3600 + 420), STOP, [300], 0, 1, Infinity, lim).transfers;
  assert.equal(at60.seconds, 3600);
  assert.equal(at60.minutes, 60);

  const R = direct(T - 3601 + 420);
  assert.equal(evaluateOrigin(R, STOP, [300], 0, 1, Infinity, lim).transfers, null);
  const c = closestOrigin(R, STOP, [300], 0, 1, Infinity, lim);
  assert.equal(c.seconds, 3601);
  assert.deepEqual(closestReason(c, lim), { kind: 'minutes', minutes: 61, transfers: 0 });
});

test('a route with 3 transfers is filtered even when it is fast enough', () => {
  const R = raptor(4, [0, 0, 0, 0, 1], [[T, 26000, 0, 4]]);
  const r = evaluateOrigin(R, STOP, [300], 0, 1, Infinity, lim);
  assert.equal(r.transfers, null);
  assert.equal(r.fastest, null);
  const why = closestReason(closestOrigin(R, STOP, [300], 0, 1, Infinity, lim), lim);
  assert.equal(why.kind, 'transfers');
  assert.equal(why.transfers, 3);
  assert.deepEqual(closestReason(null, lim), { kind: 'no_route' });
});

test('sort modes: «fewer transfers» keeps the direct 42 min ride, «fastest» takes 34 min with a transfer', () => {
  const R = raptor(3, [0, 1, 2, 2], [[28620, 26520, 60, 1], [28680, 27060, 60, 2]]);
  const { transfers: A, fastest: F } = evaluateOrigin(R, STOP, [300], 0, 1, Infinity, lim);
  assert.deepEqual([A.minutes, A.transfers], [42, 0]);
  assert.deepEqual([F.minutes, F.transfers], [34, 1]);
  assert.ok(compareRoutes(A, F, 'transfers') < 0);
  assert.ok(compareRoutes(A, F, 'fastest') > 0);
});

test('a shorter ride is not better when it means leaving home much earlier', () => {
  // A: board 07:40, at the clinic 07:58 (25 min, leave 07:33); B: board 07:20, at the clinic 07:35 (22 min, leave 07:13).
  const R = raptor(1, [0, 2], [[28680, 27600, 0, 1], [27300, 26400, 0, 1]]);
  const r = evaluateOrigin(R, STOP, [300], 0, 1, Infinity, lim);
  for (const p of [r.transfers, r.fastest]) assert.deepEqual([p.minutes, p.leave], [25, 27180]);

  // …but leaving 3 minutes earlier to save 5 minutes of travel is worth it.
  const pick = new Pick('fastest', T);
  pick.offer(0, 0, 300, 1500, 0, 300, 27180, 28680);
  pick.offer(1, 0, 300, 1200, 0, 300, 27000, 28200);
  assert.equal(pick.result().entry, 1);
  assert.equal(routeCost(1200, 27000, T), 50);
});

test('ties: fewer walking minutes first, then the later departure', () => {
  const base = { minutes: 30, transfers: 1, walk: 600, leave: 27000, seconds: 1800 };
  assert.ok(compareRoutes(base, { ...base, walk: 900 }, 'transfers') < 0);
  assert.ok(compareRoutes(base, { ...base, leave: 26940 }, 'fastest') < 0);
});

test('walking only: no transit entries, the walk to the clinic within the limit is the route', () => {
  const R = raptor(1, [0, 0], []);
  const p = evaluateOrigin(R, STOP, [], 0, 0, 600, lim).transfers;
  assert.deepEqual([p.entry, p.seconds, p.transfers, p.leave], [-1, 600, 0, T - 600]);
});

test('limits fall back to defaults and never exceed the configured bounds', () => {
  assert.deepEqual(normalizeLimits(cfg, { maxMinutes: 200, maxTransfers: 3, sort: 'bogus' }),
    { maxMinutes: 90, maxTransfers: 2, sort: 'transfers', buffer: 120 });
  assert.deepEqual(normalizeLimits(cfg, { maxMinutes: '45', maxTransfers: -1, sort: 'fastest' }),
    { maxMinutes: 45, maxTransfers: 0, sort: 'fastest', buffer: 120 });
});

test('minute split always adds up to the total', () => {
  assert.deepEqual(splitMinutes([61, 59, 1], 3), [2, 1, 0]);
  assert.deepEqual(splitMinutes([0, 0, 0], 5), [5, 0, 0]);
  assert.deepEqual(displayTimes(25200, 1800, T), { minutes: 30, leave: 25200, arrive: 27000, early: 30 });
});
