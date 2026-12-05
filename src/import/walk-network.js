import { readPbf, findNode } from './pbf.js';
import { FLAG, CLS } from './osm-tags.js';
import { haversine, projX, projY } from '../util/geo.js';
import { Grow } from '../util/binio.js';
import { log } from '../util/log.js';

function pointInRing(xs, ys, x, y) {
  let inside = false;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
    if ((ys[i] > y) !== (ys[j] > y) && x < ((xs[j] - xs[i]) * (y - ys[i])) / (ys[j] - ys[i]) + xs[i]) inside = !inside;
  }
  return inside;
}

function segmentsCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  const d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}

/**
 * Builds the pedestrian network from an OSM PBF file, clipped to bbox.
 * Vertices are way endpoints, junctions and clip cut points; edges keep their geometry.
 */
export async function buildWalkNetwork(pbfFile, { bbox, focus }) {
  const { nodes, ways, entrances } = await readPbf(pbfFile, { bbox, focus });
  const N = nodes.ids.length;
  const nW = ways.ids.length;
  const refIdx = new Int32Array(ways.refs.length);
  for (let i = 0; i < refIdx.length; i++) refIdx[i] = findNode(nodes.ids, ways.refs[i]);
  const use = new Uint8Array(N);
  for (let i = 0; i < refIdx.length; i++) { const r = refIdx[i]; if (r >= 0 && use[r] < 255) use[r]++; }
  const isV = new Uint8Array(N);
  for (let w = 0; w < nW; w++) {
    const a = ways.refStart[w]; const b = ways.refStart[w + 1];
    for (let i = a; i < b; i++) {
      const r = refIdx[i];
      if (r < 0) continue;
      const prev = i > a ? refIdx[i - 1] : -1;
      const next = i < b - 1 ? refIdx[i + 1] : -1;
      if (use[r] > 1 || prev < 0 || next < 0) isV[r] = 1;
    }
  }
  const vid = new Int32Array(N).fill(-1);
  let nV = 0;
  for (let i = 0; i < N; i++) if (isV[i]) vid[i] = nV++;
  const lat = (i) => nodes.lat[i] / 1e7;
  const lon = (i) => nodes.lon[i] / 1e7;

  const eFrom = new Grow(Int32Array, 1 << 20); const eTo = new Grow(Int32Array, 1 << 20);
  const eLen = new Grow(Float64Array, 1 << 20); const eName = new Grow(Int32Array, 1 << 20);
  const eCls = new Grow(Uint8Array, 1 << 20); const eFlags = new Grow(Uint8Array, 1 << 20);
  const eGeo = new Grow(Int32Array, 1 << 20); const gLat = new Grow(Float64Array, 1 << 21); const gLon = new Grow(Float64Array, 1 << 21);
  const emit = (from, to, len, name, cls, flags, pts) => {
    eFrom.push(from); eTo.push(to); eLen.push(len); eName.push(name); eCls.push(cls); eFlags.push(flags);
    eGeo.push(gLat.length);
    for (const p of pts) { gLat.push(lat(p)); gLon.push(lon(p)); }
  };
  let areaEdges = 0;
  for (let w = 0; w < nW; w++) {
    const a = ways.refStart[w]; const b = ways.refStart[w + 1];
    const name = ways.name[w]; const cls = ways.cls[w]; const flags = ways.flags[w];
    let start = -1; let len = 0; let pts = [];
    for (let i = a; i < b; i++) {
      const r = refIdx[i];
      if (r < 0) { start = -1; continue; }
      if (start < 0) { start = r; len = 0; pts = []; continue; }
      const p = refIdx[i - 1];
      len += haversine(lat(p), lon(p), lat(r), lon(r));
      if (isV[r]) {
        if (!(r === start && pts.length === 0)) emit(vid[start], vid[r], len, name, cls, flags, pts);
        start = r; len = 0; pts = [];
      } else pts.push(r);
    }
    // pedestrian areas: connect ring junctions with straight segments inside the polygon
    const closed = b - a >= 4 && ways.refs[a] === ways.refs[b - 1];
    if (closed && (flags & FLAG.AREA)) {
      const ring = [];
      let complete = true;
      for (let i = a; i < b - 1; i++) { if (refIdx[i] < 0) { complete = false; break; } ring.push(refIdx[i]); }
      if (!complete) continue;
      const xs = ring.map((r) => projX(lon(r))); const ys = ring.map((r) => projY(lat(r)));
      const junctions = [];
      ring.forEach((r, k) => { if (isV[r] && use[r] > 1) junctions.push(k); });
      if (junctions.length < 2 || junctions.length > 60) continue;
      for (let x = 0; x < junctions.length; x++) {
        for (let y = x + 1; y < junctions.length; y++) {
          const i = junctions[x]; const j = junctions[y];
          if (j === i + 1 || (i === 0 && j === ring.length - 1)) continue;
          const mx = (xs[i] + xs[j]) / 2; const my = (ys[i] + ys[j]) / 2;
          if (!pointInRing(xs, ys, mx, my)) continue;
          let crosses = false;
          for (let k = 0; k < ring.length && !crosses; k++) {
            const k2 = (k + 1) % ring.length;
            if (k === i || k === j || k2 === i || k2 === j) continue;
            if (segmentsCross(xs[i], ys[i], xs[j], ys[j], xs[k], ys[k], xs[k2], ys[k2])) crosses = true;
          }
          if (crosses) continue;
          const ri = ring[i]; const rj = ring[j];
          const d = haversine(lat(ri), lon(ri), lat(rj), lon(rj));
          if (d < 0.5) continue;
          emit(vid[ri], vid[rj], d, name, CLS.area_crossing, (flags & ~FLAG.AREA) | FLAG.VIRTUAL, []);
          areaEdges++;
        }
      }
    }
  }
  eGeo.push(gLat.length);
  const nE = eFrom.length;
  // largest connected component
  const parent = new Int32Array(nV);
  for (let i = 0; i < nV; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let e = 0; e < nE; e++) {
    const ra = find(eFrom.arr[e]); const rb = find(eTo.arr[e]);
    if (ra !== rb) parent[ra] = rb;
  }
  const compSize = new Int32Array(nV);
  for (let i = 0; i < nV; i++) compSize[find(i)]++;
  let best = 0;
  for (let i = 0; i < nV; i++) if (compSize[i] > compSize[best]) best = i;
  const newV = new Int32Array(nV).fill(-1);
  let kV = 0;
  for (let i = 0; i < nV; i++) if (find(i) === best) newV[i] = kV++;
  const vLat = new Float64Array(kV); const vLon = new Float64Array(kV);
  for (let i = 0; i < N; i++) {
    if (vid[i] < 0) continue;
    const nv = newV[vid[i]];
    if (nv >= 0) { vLat[nv] = lat(i); vLon[nv] = lon(i); }
  }
  let kE = 0;
  for (let e = 0; e < nE; e++) if (newV[eFrom.arr[e]] >= 0) kE++;
  const out = {
    vLat, vLon,
    eFrom: new Int32Array(kE), eTo: new Int32Array(kE), eLen: new Float64Array(kE), eName: new Int32Array(kE),
    eCls: new Uint8Array(kE), eFlags: new Uint8Array(kE), eGeoStart: new Int32Array(kE + 1),
  };
  let gCount = 0;
  for (let e = 0; e < nE; e++) if (newV[eFrom.arr[e]] >= 0) gCount += eGeo.arr[e + 1] - eGeo.arr[e];
  out.gLat = new Float64Array(gCount); out.gLon = new Float64Array(gCount);
  let k = 0; let g = 0;
  for (let e = 0; e < nE; e++) {
    if (newV[eFrom.arr[e]] < 0) continue;
    out.eFrom[k] = newV[eFrom.arr[e]]; out.eTo[k] = newV[eTo.arr[e]];
    out.eLen[k] = eLen.arr[e]; out.eName[k] = eName.arr[e]; out.eCls[k] = eCls.arr[e]; out.eFlags[k] = eFlags.arr[e];
    out.eGeoStart[k] = g;
    for (let q = eGeo.arr[e]; q < eGeo.arr[e + 1]; q++) { out.gLat[g] = gLat.arr[q]; out.gLon[g] = gLon.arr[q]; g++; }
    k++;
  }
  out.eGeoStart[kE] = g;
  const stats = {
    osmNodesInBox: N, walkableWays: nW, vertices: kV, edges: kE, areaCrossings: areaEdges,
    droppedVertices: nV - kV, droppedEdges: nE - kE,
  };
  log(`walk network: ${kV} vertices, ${kE} edges (largest component; dropped ${nV - kV} vertices in ${nE - kE} edges)`);
  return { graph: out, names: ways.names, entrances, stats };
}
