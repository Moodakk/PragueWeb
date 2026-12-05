import { PICKUP, DROPOFF } from '../import/gtfs-import.js';
import { daysBetween } from '../util/time.js';

const DAY = 86400;

/**
 * Timetable of one service date: trips of the date plus after-midnight trips of the previous date (shifted by −24 h),
 * trips of one vehicle block joined into a single through-run, grouped into FIFO route patterns.
 * Times are stored stop-major per pattern: index = patTimeOff[P] + pos * patNTrips[P] + trip.
 */
export function buildTimetable(G, date, { fromSec = -Infinity, toSec = Infinity, blockMaxLayover = 1800 } = {}) {
  const m = G.meta;
  const nDays = m.serviceNumDays;
  const di = daysBetween(m.serviceBaseDate, date);
  const { times, tplStops, tplFlags, tripTplStart, tripTimeStart, tripNStops, tripService, tripBlock } = G;
  const nT = tripRoute(G).length;
  const runs = (s, d) => d >= 0 && d < nDays && G.serviceDays[s * nDays + d] === 1;
  const lastArr = (t) => times[tripTimeStart[t] + 2 * (tripNStops[t] - 1)];
  const firstDep = (t) => times[tripTimeStart[t] + 1];

  // trip instances [trip, shift]
  const single = [];
  const blocks = new Map();
  const addInst = (t, shift) => {
    const b = tripBlock[t];
    if (b < 0) { single.push([[t, shift]]); return; }
    const k = b * 2 + (shift ? 1 : 0);
    if (!blocks.has(k)) blocks.set(k, []);
    blocks.get(k).push([t, shift]);
  };
  for (let t = 0; t < nT; t++) {
    const s = tripService[t];
    if (s < 0 || tripTplStart[t] < 0) continue;
    if (runs(s, di)) addInst(t, 0);
    if (runs(s, di - 1) && lastArr(t) >= DAY) addInst(t, -DAY);
  }
  // through-runs inside vehicle blocks
  const chains = single;
  let joined = 0;
  for (const list of blocks.values()) {
    list.sort((a, b) => firstDep(a[0]) - firstDep(b[0]) || a[0] - b[0]);
    let cur = [list[0]];
    for (let i = 1; i < list.length; i++) {
      const prev = cur[cur.length - 1][0]; const next = list[i][0];
      const junction = tplStops[tripTplStart[prev] + tripNStops[prev] - 1] === tplStops[tripTplStart[next]];
      const gap = firstDep(next) - lastArr(prev);
      if (junction && gap >= 0 && gap <= blockMaxLayover) { cur.push(list[i]); joined++; } else { chains.push(cur); cur = [list[i]]; }
    }
    chains.push(cur);
  }

  // virtual trips inside the time window, grouped by stop/flag sequence
  const groups = new Map();
  const vtList = [];
  for (const segs of chains) {
    const [t0, s0] = segs[0]; const [tl, sl] = segs[segs.length - 1];
    if (firstDep(t0) + s0 > toSec || lastArr(tl) + sl < fromSec) continue;
    const key = segs.length === 1 ? `t${tripTplStart[t0]}` : `m${segs.map(([t]) => tripTplStart[t]).join(',')}`;
    let n = 0;
    for (const [t] of segs) n += tripNStops[t];
    n -= segs.length - 1;
    const arr = new Int32Array(n); const dep = new Int32Array(n);
    const stops = new Int32Array(n); const flags = new Uint8Array(n); const segPos = [];
    let pos = 0;
    segs.forEach(([t, shift], si) => {
      const tpl = tripTplStart[t]; const ts = tripTimeStart[t];
      segPos.push(si === 0 ? 0 : pos - 1);
      for (let i = 0; i < tripNStops[t]; i++) {
        const a = times[ts + 2 * i] + shift; const d = times[ts + 2 * i + 1] + shift;
        if (si > 0 && i === 0) {
          // junction: keep arrival and drop-off of the previous trip, departure and pickup of the next one
          dep[pos - 1] = d;
          flags[pos - 1] = (flags[pos - 1] & DROPOFF) | (tplFlags[tpl] & PICKUP);
          continue;
        }
        stops[pos] = tplStops[tpl + i]; flags[pos] = tplFlags[tpl + i]; arr[pos] = a; dep[pos] = d;
        pos++;
      }
    });
    const vt = { segs, segPos, stops, flags, arr, dep };
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(vtList.length);
    vtList.push(vt);
  }

  // FIFO patterns
  const patterns = [];
  const keys = [...groups.keys()].sort();
  for (const key of keys) {
    const ids = groups.get(key);
    ids.sort((a, b) => vtList[a].dep[0] - vtList[b].dep[0] || vtList[a].arr[vtList[a].arr.length - 1] - vtList[b].arr[vtList[b].arr.length - 1] || a - b);
    const subs = [];
    for (const id of ids) {
      const v = vtList[id];
      let placed = false;
      for (const sub of subs) {
        const last = vtList[sub[sub.length - 1]];
        let ok = true;
        for (let i = 0; i < v.arr.length; i++) if (v.arr[i] < last.arr[i] || v.dep[i] < last.dep[i]) { ok = false; break; }
        if (ok) { sub.push(id); placed = true; break; }
      }
      if (!placed) subs.push([id]);
    }
    for (const sub of subs) patterns.push(sub);
  }

  const nP = patterns.length;
  const patStopStart = new Int32Array(nP + 1); const patNTrips = new Int32Array(nP);
  const patTimeOff = new Int32Array(nP); const patTripStart = new Int32Array(nP + 1);
  let nStopsTotal = 0; let nTimes = 0;
  patterns.forEach((sub, P) => {
    const n = vtList[sub[0]].stops.length;
    patStopStart[P] = nStopsTotal; patNTrips[P] = sub.length; patTimeOff[P] = nTimes; patTripStart[P] = 0;
    nStopsTotal += n; nTimes += n * sub.length;
  });
  patStopStart[nP] = nStopsTotal;
  const patStops = new Int32Array(nStopsTotal); const patFlags = new Uint8Array(nStopsTotal);
  const arr = new Int32Array(nTimes); const dep = new Int32Array(nTimes);
  const vtOrder = [];
  patterns.forEach((sub, P) => {
    const v0 = vtList[sub[0]];
    patStops.set(v0.stops, patStopStart[P]); patFlags.set(v0.flags, patStopStart[P]);
    patTripStart[P] = vtOrder.length;
    const nTr = sub.length; const off = patTimeOff[P];
    sub.forEach((id, j) => {
      const v = vtList[id];
      for (let i = 0; i < v.stops.length; i++) { arr[off + i * nTr + j] = v.arr[i]; dep[off + i * nTr + j] = v.dep[i]; }
      vtOrder.push(id);
    });
  });
  patTripStart[nP] = vtOrder.length;
  // virtual trip segments (original GTFS trips of a through-run)
  const vtSegStart = new Int32Array(vtOrder.length + 1);
  let nSeg = 0;
  vtOrder.forEach((id, x) => { vtSegStart[x] = nSeg; nSeg += vtList[id].segs.length; });
  vtSegStart[vtOrder.length] = nSeg;
  const segTrip = new Int32Array(nSeg); const segShift = new Int32Array(nSeg); const segPos = new Int32Array(nSeg);
  vtOrder.forEach((id, x) => {
    const v = vtList[id];
    v.segs.forEach(([t, shift], s) => { segTrip[vtSegStart[x] + s] = t; segShift[vtSegStart[x] + s] = shift; segPos[vtSegStart[x] + s] = v.segPos[s]; });
  });

  // stop -> (pattern, position)
  const nPhys = G.physLat.length;
  const spStart = new Int32Array(nPhys + 1);
  for (let i = 0; i < nStopsTotal; i++) spStart[patStops[i] + 1]++;
  for (let p = 1; p <= nPhys; p++) spStart[p] += spStart[p - 1];
  const fill = spStart.slice(0, nPhys);
  const spPat = new Int32Array(nStopsTotal); const spPos = new Int32Array(nStopsTotal);
  for (let P = 0; P < nP; P++) {
    for (let i = patStopStart[P]; i < patStopStart[P + 1]; i++) {
      const k = fill[patStops[i]]++;
      spPat[k] = P; spPos[k] = i - patStopStart[P];
    }
  }
  return {
    date, fromSec, toSec, nPatterns: nP,
    patStopStart, patStops, patFlags, patNTrips, patTimeOff, patTripStart, arr, dep,
    vtSegStart, segTrip, segShift, segPos,
    spStart, spPat, spPos,
    stats: { trips: vtOrder.length, patterns: nP, stopEvents: nTimes, throughRuns: joined },
  };
}

function tripRoute(G) { return G.tripRoute; }

/** Original GTFS trip segments of virtual trip x (pattern-relative positions). */
export function tripSegments(tt, x) {
  const out = [];
  for (let s = tt.vtSegStart[x]; s < tt.vtSegStart[x + 1]; s++) out.push({ trip: tt.segTrip[s], shift: tt.segShift[s], pos: tt.segPos[s] });
  return out;
}
