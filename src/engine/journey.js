import { tripSegments } from './timetable.js';
import { ARC } from './walkgraph.js';
import { splitMinutes, displayTimes } from './evaluate.js';
import { hhmm } from '../util/time.js';
import { haversine } from '../util/geo.js';

export const MODES = { 0: 'tram', 1: 'metro', 2: 'train', 3: 'bus', 4: 'ferry', 5: 'cable', 6: 'gondola', 7: 'funicular', 11: 'trolleybus', 12: 'monorail' };
const MODE_COLORS = { tram: '#7a0603', metro: '#1f6fb2', train: '#2b2b80', bus: '#007da8', ferry: '#0aa', funicular: '#a0522d', trolleybus: '#80a0c0' };
const METRO_COLORS = { A: '#00a562', B: '#f8b322', C: '#cf003d' };

export function routeInfo(G, r) {
  const ro = G.meta.routes[r] ?? { short: '?', type: 3 };
  const mode = MODES[ro.type] ?? 'bus';
  const color = mode === 'metro' && METRO_COLORS[ro.short] ? METRO_COLORS[ro.short] : ro.color ? `#${ro.color}` : MODE_COLORS[mode] ?? '#555';
  return { line: ro.short, mode, color, night: !!ro.night, regional: !!ro.regional };
}

export function stopInfo(G, p) {
  const s = G.physFirstStop[p];
  return { name: G.meta.stopNames[s], platform: G.meta.platformCodes[s] || null, lat: G.physLat[p], lon: G.physLon[p] };
}

/** Pattern containing virtual trip x. */
function patternOf(tt, x) {
  let lo = 0; let hi = tt.nPatterns - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (tt.patTripStart[m] <= x) lo = m; else hi = m - 1; }
  return lo;
}

const r5 = (v) => Math.round(v * 1e5) / 1e5;

/** Walking geometry and metadata along forward arcs of the version graph. */
function arcsGeometry(ctx, arcs) {
  const { V, B, BJ, idx } = ctx;
  const coords = []; let meters = 0; const streets = [];
  const push = (pts) => {
    for (const p of pts) {
      const q = [r5(p[0]), r5(p[1])];
      const last = coords[coords.length - 1];
      if (!last || last[0] !== q[0] || last[1] !== q[1]) coords.push(q);
    }
  };
  for (const a of arcs) {
    const f = V.csrFrom[a]; const t = V.csrTo[a];
    if (V.csrKind[a] === ARC.STREET) {
      const e = V.csrBase[a]; const ta = V.csrTa[a]; const tb = V.csrTb[a];
      push(idx.slice(e, ta, tb));
      meters += B.eLen[e] * Math.abs(tb - ta);
      const nm = B.eName[e] >= 0 ? BJ.osmNames[B.eName[e]] : null;
      if (nm && streets[streets.length - 1] !== nm && !streets.includes(nm)) streets.push(nm);
    } else {
      push([[V.vLat[f], V.vLon[f]], [V.vLat[t], V.vLon[t]]]);
      meters += haversine(V.vLat[f], V.vLon[f], V.vLat[t], V.vLon[t]);
    }
  }
  return { coords, meters, streets };
}

/** Forward walking path between vertices (Dijkstra from sources, traced back to the target). */
export function walkPath(ctx, sources, target, maxT) {
  const { dj, csr, V } = ctx;
  dj.run(csr, sources, maxT);
  if (!(dj.dist[target] < Infinity)) return null;
  const arcs = [];
  let v = target;
  for (let guard = 0; dj.pred[v] >= 0 && guard < 1e6; guard++) { const a = dj.pred[v]; arcs.push(a); v = V.csrFrom[a]; }
  arcs.reverse();
  return { start: v, seconds: dj.dist[target], arcs };
}

/** Arcs from vertex v to the clinic along the precomputed shortest-path tree. */
function clinicArcs(ctx, v) {
  const { V, VJ } = ctx;
  const arcs = [];
  for (let guard = 0; v !== VJ.clinicV && V.clinicPred[v] >= 0 && guard < 1e6; guard++) { const a = V.clinicPred[v]; arcs.push(a); v = V.csrTo[a]; }
  return v === VJ.clinicV ? arcs : null;
}

/** Geometry from an origin point to the start vertex of its walk (address → street → graph vertex). */
function originLead(ctx, origin, startV) {
  if (!origin.snap) return [];
  const { idx, V } = ctx;
  const { edge, t, lat, lon, vA, tA, tB } = origin.snap;
  const pts = [[origin.lat, origin.lon], [lat, lon]];
  const tt = startV === vA ? tA : tB;
  for (const p of idx.slice(edge, t, tt)) pts.push(p);
  pts.push([V.vLat[startV], V.vLon[startV]]);
  return pts.map((p) => [r5(p[0]), r5(p[1])]);
}

function rideCoords(G, t, i0, i1) {
  const ts = G.tripTimeStart[t] / 2; const tpl = G.tripTplStart[t];
  const stopPts = () => {
    const pts = [];
    for (let i = i0; i <= i1; i++) { const p = G.tplStops[tpl + i]; pts.push([r5(G.physLat[p]), r5(G.physLon[p])]); }
    return pts;
  };
  const sh = G.tripShape[t];
  if (sh < 0) return stopPts();
  const d0 = G.dists[ts + i0]; const d1 = G.dists[ts + i1];
  if (!(d1 > d0)) return stopPts();
  const s = G.shapeStart[sh]; const e = G.shapeStart[sh + 1];
  const at = (d) => {
    let k = s;
    while (k < e - 1 && G.shapeDist[k + 1] < d) k++;
    const a = G.shapeDist[k]; const b = G.shapeDist[Math.min(k + 1, e - 1)];
    const f = b > a ? Math.min(1, Math.max(0, (d - a) / (b - a))) : 0;
    const k2 = Math.min(k + 1, e - 1);
    return [r5(G.shapeLat[k] + f * (G.shapeLat[k2] - G.shapeLat[k])), r5(G.shapeLon[k] + f * (G.shapeLon[k2] - G.shapeLon[k]))];
  };
  const pts = [at(d0)];
  for (let k = s; k < e; k++) if (G.shapeDist[k] > d0 && G.shapeDist[k] < d1) pts.push([r5(G.shapeLat[k]), r5(G.shapeLon[k])]);
  pts.push(at(d1));
  return pts.length >= 2 ? pts : stopPts();
}

const pad = (n) => String(n).padStart(2, '0');

/** IDOS search arriving by `timeSec`; fc/tc=0 lets IDOS resolve the place names (addresses or stops) itself. */
export function idosUrl(date, timeSec, from, to) {
  const d = `${pad(date % 100)}.${pad(Math.floor(date / 100) % 100)}.${Math.floor(date / 10000)}`;
  const q = new URLSearchParams({ f: from, fc: '0', t: to, tc: '0', date: d, time: hhmm(timeSec), arr: 'true' });
  return `https://idos.cz/pid/spojeni/vysledky/?${q}`;
}

/** "Kateřinská 487/18, Praha" — the clinic in the form IDOS resolves. */
export const idosClinic = (cfg) => `${cfg.clinic.address.split(',')[0].trim()}, Praha`;

/**
 * Full description of one route: steps with Czech stop names, line numbers and directions, minute arithmetic, map geometry.
 * `origin`: { kind, label, lat, lon, snap?, group? , sources? }; `pick`: result of evaluateOrigin.
 */
export function describeJourney(ctx, prof, origin, pick, { date, deadline }) {
  const { G, V, VJ, cfg } = ctx;
  const { tt, R } = prof;
  const steps = []; const shapes = [];
  let walkSec = 0; let waitSec = 0; let rideSec = 0; let walkMeters = 0;
  const lines = [];
  const physV0 = VJ.physV0;

  if (pick.entry < 0) {
    // walking only
    let arcs = null; let lead = [];
    if (origin.sources) {
      let best = Infinity; let bv = -1;
      for (const [v, t] of origin.sources) if (t + V.clinicDist[v] < best) { best = t + V.clinicDist[v]; bv = v; }
      if (bv >= 0) { arcs = clinicArcs(ctx, bv); lead = originLead(ctx, origin, bv); }
    } else if (origin.group !== undefined) {
      let best = Infinity; let bp = -1;
      for (let k = V.gmStart[origin.group]; k < V.gmStart[origin.group + 1]; k++) {
        const p = V.gmStop[k];
        if (V.clinicDist[physV0 + p] < best) { best = V.clinicDist[physV0 + p]; bp = p; }
      }
      if (bp >= 0) arcs = clinicArcs(ctx, physV0 + bp);
    }
    const geo = arcs ? arcsGeometry(ctx, arcs) : { coords: [], meters: 0, streets: [] };
    const coords = [...lead, ...geo.coords];
    if (coords.length < 2) coords.push([origin.lat, origin.lon], [V.vLat[VJ.clinicV], V.vLon[VJ.clinicV]]);
    walkSec = pick.seconds; walkMeters = geo.meters;
    steps.push({ type: 'walk', purpose: 'direct', seconds: pick.seconds, meters: Math.round(geo.meters), streets: geo.streets.slice(0, 4), to: cfg.clinic.name });
    shapes.push({ type: 'walk', coords });
  } else {
    // access walk
    const p0 = pick.stop; const s0 = stopInfo(G, p0);
    let accessCoords = [];
    let accessMeters = 0; let accessStreets = [];
    if (origin.sources) {
      const path = walkPath(ctx, origin.sources, physV0 + p0, cfg.maxAccessWalkMinutes * 60 + 1);
      if (path) {
        const geo = arcsGeometry(ctx, path.arcs);
        accessCoords = [...originLead(ctx, origin, path.start), ...geo.coords];
        accessMeters = geo.meters; accessStreets = geo.streets;
      }
    }
    if (accessCoords.length < 2 && pick.access > 0) {
      accessCoords = [[r5(origin.lat), r5(origin.lon)], [r5(s0.lat), r5(s0.lon)]];
      accessMeters = haversine(origin.lat, origin.lon, s0.lat, s0.lon);
    }
    walkSec += pick.access; walkMeters += accessMeters;
    if (pick.access > 0 || accessCoords.length >= 2) {
      steps.push({ type: 'walk', purpose: origin.group !== undefined ? 'station' : 'access', seconds: pick.access, meters: Math.round(accessMeters), streets: accessStreets.slice(0, 4), to: s0.name, platform: s0.platform });
      if (accessCoords.length >= 2) shapes.push({ type: 'walk', coords: accessCoords });
    }
    steps.push({ type: 'wait', purpose: 'buffer', seconds: cfg.boardingBufferSeconds, at: s0.name, platform: s0.platform });
    waitSec += cfg.boardingBufferSeconds;

    let e = pick.entry;
    for (let guard = 0; guard < 8; guard++) {
      const x = R.bTrip[e]; const P = patternOf(tt, x); const j = x - tt.patTripStart[P];
      const nTr = tt.patNTrips[P]; const off = tt.patTimeOff[P]; const ps = tt.patStopStart[P];
      const b = R.bBoard[e]; const a = R.bAlight[e];
      const depT = tt.dep[off + b * nTr + j]; const arrT = tt.arr[off + a * nTr + j];
      const segs = tripSegments(tt, x);
      let first = true; let prevArr = 0;
      for (let si = 0; si < segs.length; si++) {
        const sStart = segs[si].pos;
        const sEnd = si + 1 < segs.length ? segs[si + 1].pos : tt.patStopStart[P + 1] - ps - 1;
        const i0 = Math.max(b, sStart); const i1 = Math.min(a, sEnd);
        if (i0 >= i1) continue;
        const trip = segs[si].trip;
        const ri = routeInfo(G, G.tripRoute[trip]);
        const from = stopInfo(G, tt.patStops[ps + i0]); const to = stopInfo(G, tt.patStops[ps + i1]);
        const d = tt.dep[off + i0 * nTr + j]; const r = tt.arr[off + i1 * nTr + j];
        steps.push({
          type: 'ride', mode: ri.mode, line: ri.line, color: ri.color, headsign: G.meta.headsigns[G.tripHead[trip]] ?? '',
          from: from.name, fromPlatform: from.platform, dep: hhmm(d), depSec: d,
          to: to.name, toPlatform: to.platform, arr: hhmm(r), arrSec: r, stops: i1 - i0, seconds: r - d, continues: !first,
          layover: first ? 0 : d - prevArr,
        });
        shapes.push({ type: 'ride', mode: ri.mode, line: ri.line, color: ri.color, coords: rideCoords(G, trip, i0 - sStart, i1 - sStart) });
        if (!lines.includes(ri.line)) lines.push(ri.line);
        first = false; prevArr = r;
      }
      rideSec += arrT - depT;
      const ae = R.bParent[e];
      const q = R.aStop[ae];
      const sq = stopInfo(G, q);
      if (R.aParent[ae] < 0) {
        const arcs = clinicArcs(ctx, physV0 + q);
        const geo = arcs ? arcsGeometry(ctx, arcs) : { coords: [[r5(sq.lat), r5(sq.lon)], [r5(V.vLat[VJ.clinicV]), r5(V.vLon[VJ.clinicV])]], meters: haversine(sq.lat, sq.lon, V.vLat[VJ.clinicV], V.vLon[VJ.clinicV]), streets: [] };
        walkSec += R.aWalk[ae]; walkMeters += geo.meters;
        steps.push({ type: 'walk', purpose: 'egress', seconds: R.aWalk[ae], meters: Math.round(geo.meters), streets: geo.streets.slice(0, 4), to: cfg.clinic.name });
        shapes.push({ type: 'walk', coords: geo.coords });
        break;
      }
      const next = R.aParent[ae]; const p2 = R.bStop[next]; const s2 = stopInfo(G, p2);
      const walk = R.aWalk[ae];
      let geo = { coords: [[r5(sq.lat), r5(sq.lon)], [r5(s2.lat), r5(s2.lon)]], meters: haversine(sq.lat, sq.lon, s2.lat, s2.lon), streets: [] };
      if (p2 !== q) {
        const path = walkPath(ctx, [[physV0 + q, 0]], physV0 + p2, cfg.maxTransferWalkMinutes * 60 + 1);
        if (path) geo = arcsGeometry(ctx, path.arcs);
      } else geo = { coords: [], meters: 0, streets: [] };
      const wait = R.bTime[next] - arrT - walk;
      walkSec += walk; waitSec += wait; walkMeters += geo.meters;
      steps.push({ type: 'transfer', seconds: walk, meters: Math.round(geo.meters), from: sq.name, fromPlatform: sq.platform, to: s2.name, platform: s2.platform, samePlatform: p2 === q });
      if (geo.coords.length >= 2) shapes.push({ type: 'walk', coords: geo.coords });
      steps.push({ type: 'wait', purpose: 'transfer', seconds: wait, at: s2.name, platform: s2.platform });
      e = next;
    }
  }

  const total = walkSec + waitSec + rideSec;
  if (Math.abs(total - pick.seconds) > 1) throw new Error(`route arithmetic mismatch: ${total} vs ${pick.seconds}`);
  const disp = displayTimes(pick.leave, pick.seconds, deadline);
  const [walkMin, waitMin, rideMin] = splitMinutes([walkSec, waitSec, rideSec], disp.minutes);
  const firstRide = steps.find((s) => s.type === 'ride');
  return {
    kind: pick.entry < 0 ? 'walk' : 'transit',
    seconds: pick.seconds, minutes: disp.minutes, transfers: pick.transfers,
    leave: hhmm(disp.leave), leaveSec: disp.leave, arrive: hhmm(disp.arrive), arriveSec: disp.arrive, deadline: hhmm(deadline),
    early: disp.early, earlyFlag: disp.early > cfg.earlyArrivalFlagMinutes,
    walkMin, waitMin, rideMin, walkSec, waitSec, rideSec, walkMeters: Math.round(walkMeters),
    boarding: firstRide ? { name: firstRide.from, platform: firstRide.fromPlatform } : null,
    lines, steps, shapes,
    clinicApproximate: !!VJ.clinicSnap?.approximate,
    // Door to door by the deadline; a map point or an address IDOS cannot find starts at the boarding stop.
    idos: firstRide ? idosUrl(date, deadline, origin.idosPlace || firstRide.from, idosClinic(cfg)) : null,
  };
}
