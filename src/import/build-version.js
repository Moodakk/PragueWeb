import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { importGtfs } from './gtfs-import.js';
import { FLAG } from './osm-tags.js';
import { SegmentIndex, Dijkstra, buildCsr, reverseCsr, edgeSeconds, ARC } from '../engine/walkgraph.js';
import { pointSources } from '../engine/attach.js';
import { multiSearch } from '../engine/parallel.js';
import { haversine, projX, projY, geometryContains } from '../util/geo.js';
import { Grow, loadBin, loadJson, saveBin, saveJson } from '../util/binio.js';
import { log, timer } from '../util/log.js';

export const VERSION_FORMAT = 'v1';

/** How a physical stop is connected to the walk network. */
export const ATTACH = { NONE: 0, DIRECT: 1, PATHWAYS: 2, METRO_ENTRANCES: 3, METRO_DIRECT: 4 };
export const MODE_BIT = (routeType) => 1 << routeType;
const METRO = MODE_BIT(1);

export function sha1File(file) {
  const h = crypto.createHash('sha1');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function pathwaySeconds(G, i, cfg) {
  const fixed = G.pathTime[i];
  if (fixed >= 0) return fixed;
  const a = G.pathFrom[i]; const b = G.pathTo[i];
  const dist = haversine(G.stopLat[a], G.stopLon[a], G.stopLat[b], G.stopLon[b]);
  const dl = Math.abs(G.stopLevel[a] - G.stopLevel[b]);
  const levels = Number.isFinite(dl) ? Math.max(1, dl) : 1;
  const v = cfg.walkSpeedMps; const M = cfg.metro;
  switch (G.pathMode[i]) {
    case 2: return G.pathStairs[i]
      ? Math.max(Math.abs(G.pathStairs[i]) * M.stairSecondsPerStep, dist / v)
      : Math.max((dist * cfg.stepsFactor) / v, 15 * levels);
    case 4: return Math.max(dist / 0.75, 20);
    case 5: return 60;
    case 6: case 7: return M.gateSeconds;
    default: return dist / v;
  }
}

/**
 * Builds a timetable "version": walk graph with stops attached, clinic egress, transfer footpaths,
 * access lists of all zone sample addresses and of stop groups. Written to <outRoot>/<id>/.
 */
export async function buildVersion(cfg, { baseDir, gtfsZip = null, gtfsBin = null, outRoot, threads }) {
  const done = timer('version build');
  fs.mkdirSync(outRoot, { recursive: true });
  const tmpDir = path.join(outRoot, `.tmp-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const gtfsFile = path.join(tmpDir, 'gtfs.bin');
    if (gtfsBin) fs.copyFileSync(gtfsBin, gtfsFile); else await importGtfs(gtfsZip, gtfsFile);
    const G = loadBin(gtfsFile);
    const B = loadBin(path.join(baseDir, 'base.bin'));
    const BJ = loadJson(path.join(baseDir, 'base.json'));
    const res = await buildVersionData(cfg, B, BJ, G, { threads });

    const src = gtfsZip ?? gtfsBin;
    const st = fs.statSync(src);
    const contentHash = sha1File(src);
    const hash = versionHash(cfg, BJ.id, contentHash);
    const fi = G.meta.feedInfo ?? {};
    const id = `v-${fi.start ?? G.meta.serviceBaseDate}-${hash.slice(0, 8)}`;
    saveBin(path.join(tmpDir, 'version.bin'), res.arrays, { id });
    saveJson(path.join(tmpDir, 'version.json'), {
      id,
      format: VERSION_FORMAT,
      created: new Date().toISOString(),
      baseId: BJ.id,
      gtfs: {
        file: path.basename(src), size: st.size, modified: st.mtime.toISOString(), sha1: contentHash,
        feedInfo: fi, validFrom: fi.start ?? G.meta.serviceBaseDate, validTo: fi.end ?? null, counts: G.meta.counts,
      },
      ...res.json,
    });
    const dir = path.join(outRoot, id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmpDir, dir);
    done(id);
    return { id, dir };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/** Hash behind the version id: same format, base, GTFS content and routing config give the same id. */
export function versionHash(cfg, baseId, gtfsSha1) {
  return crypto.createHash('sha1').update(`${VERSION_FORMAT}|${baseId}|${gtfsSha1}|${JSON.stringify(cfgFingerprint(cfg))}`).digest('hex');
}

/** Config values that change precomputed results (a changed value yields a new version id). */
function cfgFingerprint(cfg) {
  return [cfg.walkSpeedMps, cfg.stepsFactor, cfg.minTransferSeconds, cfg.maxAccessWalkMinutes, cfg.maxWalkOnlyMinutes,
    cfg.maxEgressWalkMinutes, cfg.maxTransferWalkMinutes, cfg.stopAccessWalkMinutes, cfg.snap, cfg.metro, cfg.clinic];
}

export async function buildVersionData(cfg, B, BJ, G, { threads } = {}) {
  const gm = G.meta;
  const g = B;
  const nBV = g.vLat.length; const nBE = g.eFrom.length;
  const nStops = G.stopLat.length; const nPhys = G.physLat.length;
  const speed = cfg.walkSpeedMps;
  const t0 = timer('segment index');
  const idx = new SegmentIndex(g);
  t0();

  // modes and routes serving each physical stop
  const physModes = new Uint16Array(nPhys);
  const physRouteSets = Array.from({ length: nPhys }, () => new Set());
  {
    const seen = new Set();
    for (let t = 0; t < G.tripRoute.length; t++) {
      const r = G.tripRoute[t]; const tpl = G.tripTplStart[t];
      if (r < 0 || tpl < 0) continue;
      const key = tpl * 100000 + r;
      if (seen.has(key)) continue;
      seen.add(key);
      const bit = MODE_BIT(gm.routes[r].type);
      for (let i = 0; i < G.tripNStops[t]; i++) { const p = G.tplStops[tpl + i]; physModes[p] |= bit; physRouteSets[p].add(r); }
    }
  }
  const served = (p) => physModes[p] !== 0;
  const physRecs = Array.from({ length: nPhys }, () => []);
  for (let s = 0; s < nStops; s++) if (G.stopType[s] === 0 && G.stopPhys[s] >= 0) physRecs[G.stopPhys[s]].push(s);

  // vertices: base | physical stops | GTFS entrances & generic nodes | clinic | split points
  const vLat = new Grow(Float64Array, nBV + nPhys + 60000); const vLon = new Grow(Float64Array, nBV + nPhys + 60000);
  for (let v = 0; v < nBV; v++) { vLat.push(g.vLat[v]); vLon.push(g.vLon[v]); }
  const physV0 = nBV;
  for (let p = 0; p < nPhys; p++) { vLat.push(G.physLat[p]); vLon.push(G.physLon[p]); }
  const stopVertex = new Int32Array(nStops).fill(-1);
  for (let s = 0; s < nStops; s++) {
    const ty = G.stopType[s];
    if (ty === 2 || ty === 3) { stopVertex[s] = vLat.length; vLat.push(G.stopLat[s]); vLon.push(G.stopLon[s]); }
  }
  for (let s = 0; s < nStops; s++) {
    const ty = G.stopType[s];
    if (ty === 0 && G.stopPhys[s] >= 0) stopVertex[s] = physV0 + G.stopPhys[s];
    else if (ty === 4 && G.stopParent[s] >= 0 && G.stopPhys[G.stopParent[s]] >= 0) stopVertex[s] = physV0 + G.stopPhys[G.stopParent[s]];
  }
  const clinicV = vLat.length;
  vLat.push(BJ.clinic.lat); vLon.push(BJ.clinic.lon);

  const okAny = (e) => (g.eFlags[e] & FLAG.VIRTUAL) === 0;
  const okSurface = (e) => (g.eFlags[e] & (FLAG.VIRTUAL | FLAG.TUNNEL | FLAG.INDOOR)) === 0;
  const attachments = []; // { edge, t, dist, lat, lon, target, extra }

  // GTFS entrances
  const entranceAttached = new Uint8Array(nStops);
  const stationEntrances = new Map();
  for (let s = 0; s < nStops; s++) {
    if (G.stopType[s] !== 2) continue;
    const st = G.stopParent[s];
    if (st >= 0) { if (!stationEntrances.has(st)) stationEntrances.set(st, []); stationEntrances.get(st).push(s); }
    const near = idx.nearest(G.stopLat[s], G.stopLon[s], cfg.snap.entranceMaxDistanceMeters, okAny);
    if (!near) continue;
    attachments.push({ ...near, target: stopVertex[s], extra: 0 });
    entranceAttached[s] = 1;
  }

  // pathways
  const pathArcs = [];
  for (let i = 0; i < G.pathFrom.length; i++) {
    const va = stopVertex[G.pathFrom[i]]; const vb = stopVertex[G.pathTo[i]];
    if (va < 0 || vb < 0 || va === vb) continue;
    const sec = pathwaySeconds(G, i, cfg);
    pathArcs.push([va, vb, sec, i]);
    if (G.pathBidir[i]) pathArcs.push([vb, va, sec, i]);
  }
  const bfs = (arcs, forward, seeds) => {
    const adj = new Map();
    for (const a of arcs) {
      const x = forward ? a[0] : a[1]; const y = forward ? a[1] : a[0];
      if (!adj.has(x)) adj.set(x, []);
      adj.get(x).push(y);
    }
    const seen = new Set(seeds); const stack = [...seeds];
    while (stack.length) { const x = stack.pop(); for (const y of adj.get(x) ?? []) if (!seen.has(y)) { seen.add(y); stack.push(y); } }
    return seen;
  };
  const seeds = [];
  for (let s = 0; s < nStops; s++) if (entranceAttached[s]) seeds.push(stopVertex[s]);
  const fromStreet = bfs(pathArcs, true, seeds); const toStreet = bfs(pathArcs, false, seeds);

  // physical stops
  const physAttach = new Uint8Array(nPhys);
  const physStation = new Int32Array(nPhys).fill(-1);
  const fallbackArcs = [];
  const M = cfg.metro; const stopMax = cfg.snap.stopMaxDistanceMeters;
  for (let p = 0; p < nPhys; p++) {
    for (const r of physRecs[p]) { const par = G.stopParent[r]; if (par >= 0 && G.stopType[par] === 1) { physStation[p] = par; break; } }
    if (!served(p)) continue;
    const pv = physV0 + p;
    if (fromStreet.has(pv) && toStreet.has(pv)) { physAttach[p] = ATTACH.PATHWAYS; continue; }
    const lat = G.physLat[p]; const lon = G.physLon[p];
    if (physModes[p] & METRO) {
      const ents = (stationEntrances.get(physStation[p]) ?? []).filter((s) => entranceAttached[s]);
      if (ents.length) {
        for (const s of ents) {
          const sec = (haversine(lat, lon, G.stopLat[s], G.stopLon[s]) * M.fallbackEntranceDetourFactor) / speed + M.fallbackVerticalSeconds;
          fallbackArcs.push([pv, stopVertex[s], sec], [stopVertex[s], pv, sec]);
        }
        physAttach[p] = ATTACH.METRO_ENTRANCES;
        continue;
      }
      const near = idx.nearest(lat, lon, stopMax, okSurface) ?? idx.nearest(lat, lon, stopMax, okAny);
      if (near) { attachments.push({ ...near, target: pv, extra: M.noEntranceVerticalSeconds }); physAttach[p] = ATTACH.METRO_DIRECT; }
      continue;
    }
    const near = idx.nearest(lat, lon, stopMax, okSurface) ?? idx.nearest(lat, lon, stopMax, okAny);
    if (near) { attachments.push({ ...near, target: pv, extra: 0 }); physAttach[p] = ATTACH.DIRECT; }
  }

  // clinic
  let clinicSnap;
  if (cfg.clinic.entranceOverride) {
    const o = cfg.clinic.entranceOverride;
    const near = idx.nearest(o.lat, o.lon, cfg.snap.maxDistanceMeters, okSurface);
    if (!near) throw new Error('clinic.entranceOverride is not near any street');
    clinicSnap = { ...near, approximate: false };
    vLat.arr[clinicV] = o.lat; vLon.arr[clinicV] = o.lon;
  } else {
    const ai = BJ.clinic.addressIndex;
    const e = B.aEdge[ai]; const t = B.aT[ai];
    const [lat, lon] = idx.slice(e, t, t)[0];
    clinicSnap = { edge: e, t, dist: B.aSnap[ai], lat, lon, approximate: true };
  }
  attachments.push({ ...clinicSnap, target: clinicV, extra: 0 });

  // split base edges at attachment points and emit arcs
  const tArcs = timer('graph arcs');
  attachments.sort((a, b) => a.edge - b.edge || a.t - b.t || a.target - b.target);
  const nArcGuess = 2 * nBE + 4 * attachments.length + 2 * pathArcs.length + fallbackArcs.length + 16;
  const A = {
    from: new Grow(Int32Array, nArcGuess), to: new Grow(Int32Array, nArcGuess), time: new Grow(Float32Array, nArcGuess),
    base: new Grow(Int32Array, nArcGuess), ta: new Grow(Float32Array, nArcGuess), tb: new Grow(Float32Array, nArcGuess),
    kind: new Grow(Uint8Array, nArcGuess),
  };
  const addArc = (f, t, sec, base, ta, tb, kind) => {
    A.from.push(f); A.to.push(t); A.time.push(sec); A.base.push(base); A.ta.push(ta); A.tb.push(tb); A.kind.push(kind);
  };
  const addStreet = (e, ta, va, tb, vb) => {
    if (va === vb) return;
    const sec = edgeSeconds(g.eLen[e] * (tb - ta), g.eFlags[e], cfg);
    addArc(va, vb, sec, e, ta, tb, ARC.STREET);
    addArc(vb, va, sec, e, tb, ta, ARC.STREET);
  };
  const splitStart = new Int32Array(nBE + 1); const splitT = new Grow(Float32Array, 65536); const splitV = new Grow(Int32Array, 65536);
  const attachVertex = new Int32Array(attachments.length);
  let ai = 0; let merged = 0;
  for (let e = 0; e < nBE; e++) {
    splitStart[e] = splitT.length;
    const len = g.eLen[e];
    let prevT = 0; let prevV = g.eFrom[e];
    while (ai < attachments.length && attachments[ai].edge === e) {
      const a = attachments[ai];
      const along = a.t * len;
      let v;
      if (along < 0.5) v = g.eFrom[e];
      else if (len - along < 0.5) v = g.eTo[e];
      else if (splitT.length > splitStart[e] && (a.t - prevT) * len < 0.5) { v = prevV; merged++; } else {
        v = vLat.length;
        vLat.push(a.lat); vLon.push(a.lon);
        addStreet(e, prevT, prevV, a.t, v);
        splitT.push(a.t); splitV.push(v);
        prevT = Math.fround(a.t); prevV = v;
      }
      attachVertex[ai] = v;
      const sec = a.dist / speed + a.extra;
      addArc(v, a.target, sec, -1, 0, 0, ARC.LINK);
      addArc(a.target, v, sec, -1, 0, 0, ARC.LINK);
      ai++;
    }
    addStreet(e, prevT, prevV, 1, g.eTo[e]);
  }
  splitStart[nBE] = splitT.length;
  for (const [f, t, sec, i] of pathArcs) addArc(f, t, sec, i, 0, 0, ARC.PATHWAY);
  for (const [f, t, sec] of fallbackArcs) addArc(f, t, sec, -1, 0, 0, ARC.METRO_FALLBACK);
  const nV = vLat.length;
  const csr = buildCsr(nV, { from: A.from.toArray(), to: A.to.toArray(), time: A.time.toArray(), base: A.base.toArray(), ta: A.ta.toArray(), tb: A.tb.toArray(), kind: A.kind.toArray() });
  tArcs(`${nV} vertices (${nV - clinicV - 1} split points, ${merged} merged), ${csr.to.length} arcs`);
  const split = { start: splitStart, t: splitT.toArray(), v: splitV.toArray() };

  // walking time from every vertex to the clinic
  const rev = reverseCsr(nV, csr);
  const dj = new Dijkstra(nV);
  const maxClinic = Math.max(cfg.maxWalkOnlyMinutes, cfg.maxEgressWalkMinutes) * 60;
  dj.run(rev, [[clinicV, 0]], maxClinic);
  const clinicDist = new Float32Array(nV).fill(Infinity);
  const clinicPred = new Int32Array(nV).fill(-1);
  for (let i = 0; i < dj.nTouched; i++) {
    const v = dj.touched[i];
    clinicDist[v] = dj.dist[v];
    if (dj.pred[v] >= 0) clinicPred[v] = rev.orig[dj.pred[v]];
  }
  const egStop = []; const egTime = [];
  for (let p = 0; p < nPhys; p++) {
    const d = clinicDist[physV0 + p];
    if (served(p) && d <= cfg.maxEgressWalkMinutes * 60) { egStop.push(p); egTime.push(Math.round(d)); }
  }
  log(`clinic egress: ${egStop.length} stops within ${cfg.maxEgressWalkMinutes} min walk`);

  // transfer footpaths (incoming per boarding stop)
  const tFp = timer('footpaths');
  const hasArcs = (v) => csr.start[v + 1] > csr.start[v];
  const target = new Int32Array(nV).fill(-1);
  for (let p = 0; p < nPhys; p++) if (served(p)) target[physV0 + p] = p;
  const fpSrc = [];
  for (let p = 0; p < nPhys; p++) if (served(p) && hasArcs(physV0 + p)) fpSrc.push(p);
  const fpRes = await multiSearch(csr, nV, target, fpSrc.map((p) => [[physV0 + p, 0]]), cfg.maxTransferWalkMinutes * 60, { threads });
  const gtfsXfer = new Map();
  for (let i = 0; i < G.xferFrom.length; i++) {
    const k = G.xferFrom[i] * nPhys + G.xferTo[i];
    gtfsXfer.set(k, Math.max(gtfsXfer.get(k) ?? 0, G.xferTime[i]));
  }
  const fp = new Map(); // key q*nPhys+p -> walk seconds
  fpSrc.forEach((q, j) => {
    for (let k = fpRes.start[j]; k < fpRes.start[j + 1]; k++) fp.set(q * nPhys + fpRes.ids[k], Math.round(fpRes.times[k]));
  });
  const detour = (q, p) => Math.round((haversine(G.physLat[q], G.physLon[q], G.physLat[p], G.physLon[p]) * M.fallbackEntranceDetourFactor) / speed);
  let gtfsOnly = 0;
  for (const k of gtfsXfer.keys()) {
    if (fp.has(k)) continue;
    const q = Math.floor(k / nPhys); const p = k % nPhys;
    if (!served(q) || !served(p)) continue;
    fp.set(k, detour(q, p)); gtfsOnly++;
  }
  // stops without any walk connection: straight-line footpaths within 400 m
  const loose = [];
  for (let p = 0; p < nPhys; p++) if (served(p) && !hasArcs(physV0 + p)) loose.push(p);
  if (loose.length) {
    const cell = 400; const grid = new Map();
    const key = (x, y) => `${x}_${y}`;
    for (let p = 0; p < nPhys; p++) {
      if (!served(p)) continue;
      const k = key(Math.floor(projX(G.physLon[p]) / cell), Math.floor(projY(G.physLat[p]) / cell));
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(p);
    }
    for (const u of loose) {
      fp.set(u * nPhys + u, 0);
      const cx = Math.floor(projX(G.physLon[u]) / cell); const cy = Math.floor(projY(G.physLat[u]) / cell);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        for (const p of grid.get(key(cx + dx, cy + dy)) ?? []) {
          if (p === u || haversine(G.physLat[u], G.physLon[u], G.physLat[p], G.physLon[p]) > 400) continue;
          const w = detour(u, p);
          if (!fp.has(u * nPhys + p)) fp.set(u * nPhys + p, w);
          if (!fp.has(p * nPhys + u)) fp.set(p * nPhys + u, w);
        }
      }
    }
  }
  const fpByP = Array.from({ length: nPhys }, () => []);
  for (const [k, walk] of fp) {
    const q = Math.floor(k / nPhys); const p = k % nPhys;
    const tau = Math.max(walk, cfg.minTransferSeconds, gtfsXfer.get(k) ?? 0);
    fpByP[p].push([q, tau, walk]);
  }
  const fpStart = new Int32Array(nPhys + 1);
  let nFp = 0;
  for (let p = 0; p < nPhys; p++) { fpStart[p] = nFp; nFp += fpByP[p].length; }
  fpStart[nPhys] = nFp;
  const fpFrom = new Int32Array(nFp); const fpTau = new Float32Array(nFp); const fpWalk = new Float32Array(nFp);
  for (let p = 0; p < nPhys; p++) {
    fpByP[p].sort((a, b) => a[0] - b[0]).forEach(([q, tau, walk], i) => { fpFrom[fpStart[p] + i] = q; fpTau[fpStart[p] + i] = tau; fpWalk[fpStart[p] + i] = walk; });
  }
  tFp(`${nFp} footpaths from ${fpSrc.length} attached stops (${gtfsOnly} GTFS-only, ${loose.length} stops without walk connection)`);

  // zone sample addresses: stops reachable on foot and walk-only time
  const tAcc = timer('sample access');
  const nS = B.sAddr.length;
  const sampleWalkOnly = new Float32Array(nS).fill(Infinity);
  const jobs = new Array(nS);
  for (let s = 0; s < nS; s++) {
    const a = B.sAddr[s];
    const src = pointSources(g, split, cfg, B.aEdge[a], B.aT[a], B.aSnap[a]);
    jobs[s] = src;
    let best = Infinity;
    for (const [v, t] of src) best = Math.min(best, t + clinicDist[v]);
    if (best <= cfg.maxWalkOnlyMinutes * 60) sampleWalkOnly[s] = Math.round(best);
  }
  const acc = await multiSearch(csr, nV, target, jobs, cfg.maxAccessWalkMinutes * 60, { threads });
  const accTime = new Float32Array(acc.times.length);
  for (let i = 0; i < accTime.length; i++) accTime[i] = Math.round(acc.times[i]);
  let noAccess = 0;
  for (let s = 0; s < nS; s++) if (acc.start[s + 1] === acc.start[s] && sampleWalkOnly[s] === Infinity) noAccess++;
  tAcc(`${nS} samples, ${acc.ids.length} access entries (avg ${(acc.ids.length / nS).toFixed(0)}), ${noAccess} without any stop`);

  // stop groups (same ASW node + name) for the stop ranking
  const tGr = timer('stop groups');
  const groupIndex = new Map(); const groups = [];
  for (let p = 0; p < nPhys; p++) {
    if (!served(p)) continue;
    const name = gm.stopNames[G.physFirstStop[p]];
    const key = G.physNode[p] ? `${G.physNode[p]}|${name}` : `p${p}`;
    let gi = groupIndex.get(key);
    if (gi === undefined) { gi = groups.length; groupIndex.set(key, gi); groups.push({ name, node: G.physNode[p], members: [] }); }
    groups[gi].members.push(p);
  }
  const districts = BJ.districts;
  const nG = groups.length;
  const groupLat = new Float64Array(nG); const groupLon = new Float64Array(nG);
  const groupDist = new Int16Array(nG).fill(-1); const groupModes = new Uint16Array(nG);
  const groupWalkOnly = new Float32Array(nG).fill(Infinity);
  const gaStart = new Int32Array(nG + 1); const gaStop = new Grow(Int32Array, 1 << 16); const gaTime = new Grow(Float32Array, 1 << 16);
  const gmStart = new Int32Array(nG + 1); const gmStop = new Grow(Int32Array, 1 << 15);
  const groupMeta = [];
  const dj2 = new Dijkstra(nV);
  groups.forEach((gr, gi) => {
    let la = 0; let lo = 0;
    const routes = new Set();
    gmStart[gi] = gmStop.length;
    for (const p of gr.members) {
      la += G.physLat[p]; lo += G.physLon[p]; groupModes[gi] |= physModes[p];
      for (const r of physRouteSets[p]) routes.add(r);
      gmStop.push(p);
    }
    groupLat[gi] = la / gr.members.length; groupLon[gi] = lo / gr.members.length;
    const di = districts.findIndex((d) => groupLon[gi] >= d.bbox[0] && groupLon[gi] <= d.bbox[2] && groupLat[gi] >= d.bbox[1]
      && groupLat[gi] <= d.bbox[3] && geometryContains(d.geometry, groupLon[gi], groupLat[gi]));
    groupDist[gi] = di;
    const sources = new Map();
    const loneMembers = [];
    for (const p of gr.members) {
      const at = physAttach[p];
      if ((at === ATTACH.PATHWAYS || at === ATTACH.METRO_ENTRANCES) && physStation[p] >= 0) {
        for (const s of stationEntrances.get(physStation[p]) ?? []) if (entranceAttached[s]) sources.set(stopVertex[s], 0);
      } else if (hasArcs(physV0 + p)) sources.set(physV0 + p, 0);
      else loneMembers.push(p);
    }
    const own = new Set(gr.members);
    gaStart[gi] = gaStop.length;
    if (sources.size) {
      dj2.run(csr, [...sources.entries()], cfg.stopAccessWalkMinutes * 60, (v, t) => {
        const p = target[v];
        if (p >= 0 && own.has(p)) { gaStop.push(p); gaTime.push(Math.round(t)); }
      });
      let best = Infinity;
      for (const v of sources.keys()) best = Math.min(best, clinicDist[v]);
      if (best <= cfg.maxWalkOnlyMinutes * 60) groupWalkOnly[gi] = Math.round(best);
    }
    for (const p of loneMembers) { gaStop.push(p); gaTime.push(0); }
    const lines = [...routes].map((r) => gm.routes[r]).sort((a, b) => a.type - b.type || a.short.localeCompare(b.short, 'cs', { numeric: true }));
    groupMeta.push({ name: gr.name, node: gr.node, lines: [...new Set(lines.map((r) => r.short))] });
  });
  gaStart[nG] = gaStop.length; gmStart[nG] = gmStop.length;
  const groupsInPrague = [...groupDist].filter((d) => d >= 0).length;
  tGr(`${nG} stop groups (${groupsInPrague} in Prague), ${gaStop.length} access entries`);

  // routes per physical stop (for the stop layer)
  const prStart = new Int32Array(nPhys + 1); const prRoute = new Grow(Int32Array, 1 << 16);
  for (let p = 0; p < nPhys; p++) { prStart[p] = prRoute.length; for (const r of [...physRouteSets[p]].sort((a, b) => a - b)) prRoute.push(r); }
  prStart[nPhys] = prRoute.length;
  const prRouteArr = prRoute.toArray();

  const attachCounts = Object.fromEntries(Object.entries(ATTACH).map(([k, v]) => [k, 0]));
  let servedCount = 0;
  for (let p = 0; p < nPhys; p++) if (served(p)) { servedCount++; attachCounts[Object.keys(ATTACH)[physAttach[p]]]++; }
  const stats = {
    vertices: nV, arcs: csr.to.length, splitPoints: split.t.length, servedStops: servedCount, stopAttachment: attachCounts,
    entrances: [...G.stopType].filter((t) => t === 2).length, entrancesAttached: entranceAttached.reduce((a, b) => a + b, 0),
    pathwayArcs: pathArcs.length, metroFallbackArcs: fallbackArcs.length, egressStops: egStop.length, footpaths: nFp,
    gtfsOnlyFootpaths: gtfsOnly, looseStops: loose.length, samples: nS, accessEntries: acc.ids.length,
    samplesWalkOnly: [...sampleWalkOnly].filter(Number.isFinite).length, samplesWithoutAccess: noAccess,
    stopGroups: nG, stopGroupsInPrague: groupsInPrague,
  };
  log('version stats', JSON.stringify(stats));
  return {
    arrays: {
      vLat: vLat.toArray(), vLon: vLon.toArray(),
      csrStart: csr.start, csrTo: csr.to, csrFrom: csr.from, csrTime: csr.time, csrBase: csr.base, csrTa: csr.ta, csrTb: csr.tb, csrKind: csr.kind,
      splitStart: split.start, splitT: split.t, splitV: split.v,
      stopVertex, physAttach, physModes, physStation, prStart, prRoute: prRouteArr,
      clinicDist, clinicPred, egressStop: Int32Array.from(egStop), egressTime: Float32Array.from(egTime),
      fpStart, fpFrom, fpTau, fpWalk,
      sampleWalkOnly, accStart: acc.start, accStop: acc.ids, accTime,
      groupLat, groupLon, groupDist, groupModes, groupWalkOnly, gaStart, gaStop: gaStop.toArray(), gaTime: gaTime.toArray(),
      gmStart, gmStop: gmStop.toArray(),
    },
    json: {
      physV0, clinicV, clinicSnap: { edge: clinicSnap.edge, t: clinicSnap.t, dist: clinicSnap.dist, approximate: clinicSnap.approximate },
      groups: groupMeta, stats,
    },
  };
}
