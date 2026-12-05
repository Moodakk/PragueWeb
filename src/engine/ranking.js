import { evaluateOrigin, closestOrigin, compareRoutes, median, displayTimes } from './evaluate.js';
import { routeInfo } from './journey.js';
import { PICKUP } from '../import/gtfs-import.js';
import { simplifyLatLon, unprojLat, unprojLon } from '../util/geo.js';
import { hhmm, daysBetween } from '../util/time.js';
import { Lru } from './engine.js';

const r5 = (v) => Math.round(v * 1e5) / 1e5;
const r3 = (v) => Math.round(v * 1000) / 1000;

/** Route of the first ride (the GTFS trip departing at the boarding position of virtual trip R.bTrip[e]). */
export function boardingRoute(G, tt, R, e) {
  const x = R.bTrip[e]; const b = R.bBoard[e];
  let trip = -1;
  for (let s = tt.vtSegStart[x]; s < tt.vtSegStart[x + 1]; s++) if (tt.segPos[s] <= b) trip = tt.segTrip[s];
  return trip >= 0 ? G.tripRoute[trip] : -1;
}

/** Aggregate of sample results: count, suitable count, share, medians and range among suitable samples. */
function aggregate(st, samples) {
  const okList = samples.filter((s) => st.ok[s]);
  const mins = okList.map((s) => st.min[s]);
  const trs = okList.map((s) => st.tr[s]);
  let errors = 0;
  for (const s of samples) errors += st.err[s];
  return {
    points: samples.length, ok: okList.length, errors,
    share: samples.length ? r3(okList.length / samples.length) : 0,
    medMinutes: median(mins), medTransfers: median(trs),
    minMinutes: mins.length ? Math.min(...mins) : null, maxMinutes: mins.length ? Math.max(...mins) : null,
    okList,
  };
}

/** Zone/district order: share of suitable points, then median transfers and median minutes (swapped in "fastest"). */
export function compareAggregates(a, b, sort) {
  const sh = b.ok * a.points - a.ok * b.points;
  if (sh) return sh;
  if (!a.ok || !b.ok) return b.ok - a.ok;
  const c = sort === 'transfers'
    ? a.medTransfers - b.medTransfers || a.medMinutes - b.medMinutes
    : a.medMinutes - b.medMinutes || a.medTransfers - b.medTransfers;
  return c || b.ok - a.ok;
}

function topStops(G, st, samples, k = 3) {
  const m = new Map();
  for (const s of samples) {
    const p = st.stop[s];
    const key = p < 0 ? '' : G.meta.stopNames[G.physFirstStop[p]];
    let o = m.get(key);
    if (!o) { o = { name: key || null, walk: p < 0, n: 0, lines: new Map() }; m.set(key, o); }
    o.n++;
    if (st.line[s] >= 0) { const l = G.meta.routes[st.line[s]].short; o.lines.set(l, (o.lines.get(l) ?? 0) + 1); }
  }
  return [...m.values()]
    .sort((a, b) => b.n - a.n || (a.name ?? '').localeCompare(b.name ?? '', 'cs'))
    .slice(0, k)
    .map((o) => ({
      name: o.name, walk: o.walk, n: o.n,
      lines: [...o.lines.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'cs', { numeric: true })).slice(0, 4).map((e) => e[0]),
    }));
}

function cellBounds(B, size, c) {
  const x0 = B.cIx[c] * size; const y0 = B.cIy[c] * size;
  return [r5(unprojLat(y0)), r5(unprojLon(x0)), r5(unprojLat(y0 + size)), r5(unprojLon(x0 + size))];
}

/** Results of every zone sample for one query (typed arrays indexed by sample). */
function evaluateSamples(E, prof, lim) {
  const { V, B, G } = E;
  const { R, tt } = prof;
  const nS = B.sAddr.length;
  const st = {
    ok: new Uint8Array(nS), err: new Uint8Array(nS), sec: new Float64Array(nS), min: new Int32Array(nS),
    tr: new Int8Array(nS), walk: new Float64Array(nS), leave: new Float64Array(nS),
    stop: new Int32Array(nS).fill(-1), line: new Int32Array(nS).fill(-1), errors: 0, suitable: 0,
  };
  for (let s = 0; s < nS; s++) {
    try {
      const p = evaluateOrigin(R, V.accStop, V.accTime, V.accStart[s], V.accStart[s + 1], V.sampleWalkOnly[s], lim)[lim.sort];
      if (!p) continue;
      st.ok[s] = 1; st.suitable++;
      st.sec[s] = p.seconds; st.min[s] = p.minutes; st.tr[s] = p.transfers; st.walk[s] = p.walk; st.leave[s] = p.leave;
      st.stop[s] = p.stop; st.line[s] = p.entry >= 0 ? boardingRoute(G, tt, R, p.entry) : -1;
    } catch {
      st.err[s] = 1; st.errors++;
    }
  }
  return st;
}

function representative(st, okList, sort) {
  if (!okList.length) return -1;
  const sum = (s) => ({ minutes: st.min[s], transfers: st.tr[s], walk: st.walk[s], leave: st.leave[s], seconds: st.sec[s] });
  const sorted = okList.slice().sort((x, y) => compareRoutes(sum(x), sum(y), sort) || x - y);
  return sorted[(sorted.length - 1) >> 1];
}

/** Why the closest route (ignoring the limits) is not suitable: too long, or too many transfers. */
export function closestReason(best, lim) {
  if (!best) return { kind: 'no_route' };
  return { kind: best.seconds > lim.maxMinutes * 60 ? 'minutes' : 'transfers', minutes: best.minutes, transfers: best.transfers };
}

/**
 * Why a district has no suitable point: the closest route ignoring the limits, or no route at all.
 * A calculation error in any of its points makes the answer unreliable, so it is reported as an error, never as «no route».
 */
function districtReason(E, prof, lim, samples, agg) {
  if (!agg.points) return { kind: 'no_points' };
  if (agg.errors) return { kind: 'error' };
  const { V } = E;
  let best = null;
  for (const s of samples) {
    let c = null;
    try { c = closestOrigin(prof.R, V.accStop, V.accTime, V.accStart[s], V.accStart[s + 1], V.sampleWalkOnly[s], lim); } catch { return { kind: 'error' }; }
    if (c && (!best || c.seconds < best.seconds || (c.seconds === best.seconds && c.transfers < best.transfers))) best = c;
  }
  return closestReason(best, lim);
}

/** Physical stops with at least one departure (boarding allowed, not the last stop) inside the timetable window. */
function boardableStops(tt, nPhys) {
  const out = new Uint8Array(nPhys);
  for (let P = 0; P < tt.nPatterns; P++) {
    const ps = tt.patStopStart[P]; const n = tt.patStopStart[P + 1] - ps; const nTr = tt.patNTrips[P]; const off = tt.patTimeOff[P];
    for (let i = 0; i < n - 1; i++) {
      const p = tt.patStops[ps + i];
      if (out[p] || !(tt.patFlags[ps + i] & PICKUP)) continue;
      for (let j = 0; j < nTr; j++) {
        const d = tt.dep[off + i * nTr + j];
        if (d >= tt.fromSec && d <= tt.toSec) { out[p] = 1; break; }
      }
    }
  }
  return out;
}

/**
 * City-wide ranking for one query: zones (400 m cells), city districts and stop groups, plus the cell layer and summary counts.
 * Cached per version, date, time and limits.
 */
export function rankAll(E, Q) {
  const hit = E.cache.get(Q.key);
  if (hit) return hit;
  const t0 = Date.now();
  const prof = E.profile(Q.date, Q.T);
  const tProfile = Date.now() - t0;
  const { V, B, BJ, G, VJ } = E;
  const { R, tt } = prof;
  const lim = Q.lim; const sort = lim.sort;
  const st = evaluateSamples(E, prof, lim);
  const size = BJ.cellSize;
  const dName = (d) => (d >= 0 ? BJ.districts[d].nazev : null);

  // zones
  const nC = B.cIx.length;
  const zones = []; const cells = []; const zoneAgg = new Map();
  let cellsInPrague = 0; let cellsNoAddress = 0; let cellsDataGap = 0;
  for (let c = 0; c < nC; c++) {
    const f = B.cFlags[c];
    if (f & 4 || B.cSampleStart[c + 1] > B.cSampleStart[c]) cellsInPrague++;
    if (f & 1) cellsNoAddress++;
    if (f & 2) cellsDataGap++;
    const s0 = B.cSampleStart[c]; const s1 = B.cSampleStart[c + 1];
    if (s1 === s0) continue;
    const samples = [];
    for (let s = s0; s < s1; s++) samples.push(s);
    const a = aggregate(st, samples);
    zoneAgg.set(c, a);
    cells.push([c, a.points, a.ok, a.errors, a.medMinutes, a.minMinutes, a.maxMinutes, a.medTransfers]);
    if (!a.ok) continue;
    const info = E.cellInfo[c];
    const b = cellBounds(B, size, c);
    zones.push({
      id: c, lat: r5((b[0] + b[2]) / 2), lon: r5((b[1] + b[3]) / 2),
      part: info.part, district: dName(info.district), districts: info.districts.map(dName), streets: info.streets,
      points: a.points, ok: a.ok, share: a.share, errors: a.errors,
      medMinutes: a.medMinutes, medTransfers: a.medTransfers, minMinutes: a.minMinutes, maxMinutes: a.maxMinutes,
      stops: topStops(G, st, a.okList), rep: representative(st, a.okList, sort),
    });
  }
  zones.sort((x, y) => compareAggregates(x, y, sort) || x.id - y.id);
  zones.forEach((z, i) => { z.rank = i + 1; });
  const zoneRank = new Map(zones.map((z) => [z.id, z.rank]));

  // districts (all samples bound to the official MOMC polygons)
  const nD = BJ.districts.length;
  const byDist = Array.from({ length: nD }, () => []);
  const zonesOfDist = Array.from({ length: nD }, () => new Set());
  for (let s = 0; s < B.sAddr.length; s++) {
    const d = B.aDist[B.sAddr[s]];
    if (d < 0) continue;
    byDist[d].push(s);
    const c = B.sCell[s];
    if (st.ok[s] && c >= 0 && zoneRank.has(c)) zonesOfDist[d].add(c);
  }
  const districts = BJ.districts.map((d, i) => {
    const a = aggregate(st, byDist[i]);
    const zs = [...zonesOfDist[i]].sort((x, y) => zoneRank.get(x) - zoneRank.get(y));
    return {
      index: i, name: d.nazev, obvod: d.obvod, kod: d.kod,
      points: a.points, ok: a.ok, share: a.share, errors: a.errors,
      medMinutes: a.medMinutes, medTransfers: a.medTransfers, minMinutes: a.minMinutes, maxMinutes: a.maxMinutes,
      stops: topStops(G, st, a.okList, 4), zones: zs.slice(0, 30), zoneCount: zs.length,
      reason: a.ok ? null : districtReason(E, prof, lim, byDist[i], a),
    };
  });
  districts.sort((x, y) => compareAggregates(x, y, sort) || x.name.localeCompare(y.name, 'cs'));
  districts.forEach((d, i) => { d.rank = i + 1; });

  // stop groups («Старт від зупинки»)
  const inWindow = boardableStops(tt, E.nPhys);
  const stops = [];
  let platformsInPrague = 0; let platformsServed = 0; let nodesServed = 0; let stopErrors = 0;
  for (let gi = 0; gi < VJ.groups.length; gi++) {
    if (V.groupDist[gi] < 0) continue;
    let served = false;
    for (let k = V.gmStart[gi]; k < V.gmStart[gi + 1]; k++) {
      platformsInPrague++;
      if (inWindow[V.gmStop[k]]) { platformsServed++; served = true; }
    }
    if (served) nodesServed++;
    const g = VJ.groups[gi];
    let p = null; let error = false;
    try {
      p = evaluateOrigin(R, V.gaStop, V.gaTime, V.gaStart[gi], V.gaStart[gi + 1], V.groupWalkOnly[gi], lim)[sort];
    } catch { error = true; stopErrors++; }
    const item = {
      group: gi, name: g.name, lines: g.lines, modes: V.groupModes[gi], lat: r5(V.groupLat[gi]), lon: r5(V.groupLon[gi]),
      district: dName(V.groupDist[gi]), served, ok: !!p, error,
    };
    if (p) {
      const line = p.entry >= 0 ? boardingRoute(G, tt, R, p.entry) : -1;
      const disp = displayTimes(p.leave, p.seconds, Q.T);
      Object.assign(item, {
        minutes: p.minutes, seconds: p.seconds, transfers: p.transfers, walk: p.walk, leave: p.leave, arrive: p.arrive,
        dep: hhmm(disp.leave), arr: hhmm(disp.arrive), early: disp.early,
        walkOnly: p.entry < 0, line: line >= 0 ? routeInfo(G, line).line : null,
        boarding: p.stop >= 0 ? G.meta.stopNames[G.physFirstStop[p.stop]] : null,
      });
    } else if (!error) {
      try {
        const c = closestOrigin(R, V.gaStop, V.gaTime, V.gaStart[gi], V.gaStart[gi + 1], V.groupWalkOnly[gi], lim);
        item.reason = !served && !c ? { kind: 'no_service' } : closestReason(c, lim);
      } catch { item.error = true; stopErrors++; }
    }
    stops.push(item);
  }
  stops.sort((a, b) => (a.ok === b.ok ? (a.ok ? compareRoutes(a, b, sort) : 0) : a.ok ? -1 : 1) || a.name.localeCompare(b.name, 'cs') || a.group - b.group);
  let rank = 0;
  for (const s of stops) if (s.ok) s.rank = ++rank;

  const summary = {
    version: E.id, date: Q.date, time: hhmm(Q.T),
    districts: { total: nD, withResult: districts.filter((d) => d.ok).length, explained: districts.filter((d) => !d.ok).length },
    zones: {
      cells: cellsInPrague, withAddresses: cells.length, suitable: zones.length,
      noSuitable: cells.length - zones.length, noAddress: cellsNoAddress, dataGap: cellsDataGap,
    },
    points: { checked: B.sAddr.length, suitable: st.suitable, errors: st.errors, addresses: B.aAdm.length },
    stops: {
      platformsInPrague, platformsServed, nodesInPrague: stops.length, nodesServed,
      nodesSuitable: rank, errors: stopErrors,
    },
    gtfs: VJ.gtfs.counts,
    ms: { profile: tProfile, total: Date.now() - t0, timetable: prof.ms.timetable, raptor: prof.ms.raptor },
  };
  const res = { query: E.publicQuery(Q), summary, zones, districts, stops, cells, st, zoneAgg };
  E.cache.set(Q.key, res);
  return res;
}

/** Public part of the ranking (without per-sample arrays). */
export function rankingPayload(res) {
  const { query, summary, zones, districts, stops, cells } = res;
  return { query, summary, zones, districts, stops, cells };
}

/** One zone with its checked address points (each with its own best route) for the zone card. */
export function zoneDetail(E, Q, res, id) {
  const { B, G } = E;
  const c = Number(id);
  if (!(Number.isInteger(c) && c >= 0 && c < B.cIx.length)) return null;
  const st = res.st;
  const zone = res.zones.find((z) => z.id === c) ?? null;
  const a = res.zoneAgg.get(c) ?? null;
  const points = [];
  for (let s = B.cSampleStart[c]; s < B.cSampleStart[c + 1]; s++) {
    const ai = B.sAddr[s];
    const p = st.stop[s];
    points.push({
      sample: s, adm: B.aAdm[ai], label: E.addressLabel(ai), lat: r5(B.aLat[ai]), lon: r5(B.aLon[ai]),
      ok: !!st.ok[s], error: !!st.err[s],
      minutes: st.ok[s] ? st.min[s] : null, transfers: st.ok[s] ? st.tr[s] : null,
      stop: st.ok[s] && p >= 0 ? G.meta.stopNames[G.physFirstStop[p]] : null, walkOnly: !!st.ok[s] && p < 0,
      line: st.ok[s] && st.line[s] >= 0 ? G.meta.routes[st.line[s]].short : null,
    });
  }
  const info = E.cellInfo[c];
  return {
    id: c, zone, bounds: cellBounds(B, E.BJ.cellSize, c), flags: B.cFlags[c], part: info.part,
    districts: info.districts.map((d) => E.BJ.districts[d]?.nazev ?? null), streets: info.streets,
    aggregate: a && { points: a.points, ok: a.ok, share: a.share, errors: a.errors, medMinutes: a.medMinutes, medTransfers: a.medTransfers, minMinutes: a.minMinutes, maxMinutes: a.maxMinutes },
    rep: zone ? zone.rep : -1, points,
  };
}

/** Static cell layer: bounds and data flags of every grid cell in Prague. */
export function cellsLayer(E) {
  if (E.cellsLayerCache) return E.cellsLayerCache;
  const { B, BJ } = E;
  const out = [];
  for (let c = 0; c < B.cIx.length; c++) {
    const f = B.cFlags[c];
    if (!(f & 4) && B.cSampleStart[c + 1] === B.cSampleStart[c]) continue;
    out.push([c, ...cellBounds(B, BJ.cellSize, c), f]);
  }
  E.cellsLayerCache = { cellSize: BJ.cellSize, cells: out };
  return E.cellsLayerCache;
}

/** Simplified district polygons for the map. */
export function districtsLayer(E) {
  if (E.districtsLayerCache) return E.districtsLayerCache;
  E.districtsLayerCache = {
    type: 'FeatureCollection',
    features: E.BJ.districts.map((d, i) => ({ type: 'Feature', properties: { index: i, name: d.nazev, obvod: d.obvod, kod: d.kod }, geometry: d.display ?? d.geometry })),
  };
  return E.districtsLayerCache;
}

const MODE_ORDER = { bus: 0, trolleybus: 1, ferry: 2, funicular: 3, cable: 3, gondola: 3, tram: 4, train: 5, metro: 6 };

/** PID lines running on `date`: up to two shapes per route (most frequent and longest), clipped to Prague. */
export function linesLayer(E, date) {
  E.linesCache ??= new Lru(3);
  const hit = E.linesCache.get(date);
  if (hit) return hit;
  const { G, BJ } = E;
  const m = G.meta; const nDays = m.serviceNumDays;
  const di = daysBetween(m.serviceBaseDate, date);
  let bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const d of BJ.districts) bb = [Math.min(bb[0], d.bbox[0]), Math.min(bb[1], d.bbox[1]), Math.max(bb[2], d.bbox[2]), Math.max(bb[3], d.bbox[3])];
  const mx = 0.01; const box = [bb[0] - mx, bb[1] - mx * 0.65, bb[2] + mx, bb[3] + mx * 0.65];
  const inBox = (la, lo) => lo >= box[0] && lo <= box[2] && la >= box[1] && la <= box[3];
  const counts = new Map();
  for (let t = 0; t < G.tripRoute.length; t++) {
    const s = G.tripService[t];
    if (s < 0 || di < 0 || di >= nDays || G.serviceDays[s * nDays + di] !== 1) continue;
    const r = G.tripRoute[t]; const sh = G.tripShape[t];
    if (sh < 0) continue;
    let mm = counts.get(r);
    if (!mm) { mm = new Map(); counts.set(r, mm); }
    mm.set(sh, (mm.get(sh) ?? 0) + 1);
  }
  const lines = [];
  for (const [r, mm] of counts) {
    const byCount = [...mm.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const len = (sh) => G.shapeDist[G.shapeStart[sh + 1] - 1] - G.shapeDist[G.shapeStart[sh]];
    const longest = [...mm.keys()].sort((a, b) => len(b) - len(a) || a - b)[0];
    const pick = [...new Set([byCount[0][0], longest])];
    const parts = [];
    for (const sh of pick) {
      let run = [];
      const flush = () => { if (run.length >= 2) parts.push(simplifyLatLon(run, 12).map((p) => [r5(p[0]), r5(p[1])])); run = []; };
      let prevOut = null;
      for (let k = G.shapeStart[sh]; k < G.shapeStart[sh + 1]; k++) {
        const p = [G.shapeLat[k], G.shapeLon[k]];
        if (inBox(p[0], p[1])) {
          if (!run.length && prevOut) run.push(prevOut);
          run.push(p); prevOut = null;
        } else {
          if (run.length) { run.push(p); flush(); }
          prevOut = p;
        }
      }
      flush();
    }
    if (!parts.length) continue;
    const ri = routeInfo(G, r);
    lines.push({ ...ri, name: m.routes[r].long, parts });
  }
  lines.sort((a, b) => (MODE_ORDER[a.mode] ?? 0) - (MODE_ORDER[b.mode] ?? 0) || a.line.localeCompare(b.line, 'cs', { numeric: true }));
  const out = { date, lines };
  E.linesCache.set(date, out);
  return out;
}
