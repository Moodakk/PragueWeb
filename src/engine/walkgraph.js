import { MinHeap } from '../util/heap.js';
import { projX, projY, unprojLat, unprojLon, segDist2 } from '../util/geo.js';
import { FLAG } from '../import/osm-tags.js';

/** Walking time of a whole base edge in seconds. */
export function edgeSeconds(len, flags, cfg) {
  return (len / cfg.walkSpeedMps) * (flags & FLAG.STEPS ? cfg.stepsFactor : 1);
}

/**
 * Grid index over the polyline segments of the base walk graph, used for snapping points to streets.
 */
export class SegmentIndex {
  constructor(g, cellSize = 100) {
    const nE = g.eFrom.length;
    const nP = g.gLat.length + 2 * nE;
    this.g = g;
    this.cell = cellSize;
    this.pStart = new Int32Array(nE + 1);
    this.px = new Float64Array(nP); this.py = new Float64Array(nP); this.pCum = new Float64Array(nP);
    this.pEdge = new Int32Array(nP);
    let k = 0;
    for (let e = 0; e < nE; e++) {
      this.pStart[e] = k;
      const add = (lat, lon) => {
        this.px[k] = projX(lon); this.py[k] = projY(lat); this.pEdge[k] = e;
        this.pCum[k] = k > this.pStart[e] ? this.pCum[k - 1] + Math.hypot(this.px[k] - this.px[k - 1], this.py[k] - this.py[k - 1]) : 0;
        k++;
      };
      add(g.vLat[g.eFrom[e]], g.vLon[g.eFrom[e]]);
      for (let q = g.eGeoStart[e]; q < g.eGeoStart[e + 1]; q++) add(g.gLat[q], g.gLon[q]);
      add(g.vLat[g.eTo[e]], g.vLon[g.eTo[e]]);
    }
    this.pStart[nE] = k;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (let i = 0; i < k; i++) {
      if (this.px[i] < minX) minX = this.px[i]; if (this.px[i] > maxX) maxX = this.px[i];
      if (this.py[i] < minY) minY = this.py[i]; if (this.py[i] > maxY) maxY = this.py[i];
    }
    this.minX = minX; this.minY = minY;
    this.nx = Math.max(1, Math.ceil((maxX - minX) / cellSize) + 1);
    this.ny = Math.max(1, Math.ceil((maxY - minY) / cellSize) + 1);
    const counts = new Int32Array(this.nx * this.ny + 1);
    const forEachCell = (a, fn) => {
      const x0 = Math.floor((Math.min(this.px[a], this.px[a + 1]) - minX) / cellSize);
      const x1 = Math.floor((Math.max(this.px[a], this.px[a + 1]) - minX) / cellSize);
      const y0 = Math.floor((Math.min(this.py[a], this.py[a + 1]) - minY) / cellSize);
      const y1 = Math.floor((Math.max(this.py[a], this.py[a + 1]) - minY) / cellSize);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) fn(y * this.nx + x);
    };
    for (let e = 0; e < nE; e++) for (let a = this.pStart[e]; a < this.pStart[e + 1] - 1; a++) forEachCell(a, (c) => { counts[c + 1]++; });
    for (let i = 1; i < counts.length; i++) counts[i] += counts[i - 1];
    this.cellStart = counts;
    this.cellSeg = new Int32Array(counts[counts.length - 1]);
    const fill = counts.slice(0, -1);
    for (let e = 0; e < nE; e++) for (let a = this.pStart[e]; a < this.pStart[e + 1] - 1; a++) forEachCell(a, (c) => { this.cellSeg[fill[c]++] = a; });
  }

  /**
   * Nearest edge to (lat, lon) within maxDist meters accepted by `accept(edge)`.
   * Returns { edge, t (0..1 along the edge), dist, lat, lon } or null.
   */
  nearest(lat, lon, maxDist, accept = null) {
    const x = projX(lon); const y = projY(lat);
    const cs = this.cell;
    const cx0 = Math.floor((x - maxDist - this.minX) / cs); const cx1 = Math.floor((x + maxDist - this.minX) / cs);
    const cy0 = Math.floor((y - maxDist - this.minY) / cs); const cy1 = Math.floor((y + maxDist - this.minY) / cs);
    let best = maxDist * maxDist; let bestA = -1; let bestT = 0;
    for (let cy = Math.max(0, cy0); cy <= Math.min(this.ny - 1, cy1); cy++) {
      for (let cx = Math.max(0, cx0); cx <= Math.min(this.nx - 1, cx1); cx++) {
        const c = cy * this.nx + cx;
        for (let i = this.cellStart[c]; i < this.cellStart[c + 1]; i++) {
          const a = this.cellSeg[i];
          const { d2, t } = segDist2(x, y, this.px[a], this.py[a], this.px[a + 1], this.py[a + 1]);
          if (d2 < best || (d2 === best && bestA >= 0 && this.pEdge[a] < this.pEdge[bestA])) {
            if (accept && !accept(this.pEdge[a])) continue;
            best = d2; bestA = a; bestT = t;
          }
        }
      }
    }
    if (bestA < 0) return null;
    const e = this.pEdge[bestA];
    const total = this.pCum[this.pStart[e + 1] - 1];
    const along = this.pCum[bestA] + bestT * (this.pCum[bestA + 1] - this.pCum[bestA]);
    const sx = this.px[bestA] + bestT * (this.px[bestA + 1] - this.px[bestA]);
    const sy = this.py[bestA] + bestT * (this.py[bestA + 1] - this.py[bestA]);
    return { edge: e, t: total > 0 ? along / total : 0, dist: Math.sqrt(best), lat: unprojLat(sy), lon: unprojLon(sx) };
  }

  /** Polyline [[lat, lon], ...] of edge e between fractions ta and tb (ta may be > tb). */
  slice(e, ta, tb) {
    const s = this.pStart[e]; const end = this.pStart[e + 1] - 1;
    const total = this.pCum[end];
    const pointAt = (t) => {
      const d = t * total;
      let i = s;
      while (i < end - 1 && this.pCum[i + 1] < d) i++;
      const segLen = this.pCum[i + 1] - this.pCum[i];
      const f = segLen > 0 ? (d - this.pCum[i]) / segLen : 0;
      return { i, x: this.px[i] + f * (this.px[i + 1] - this.px[i]), y: this.py[i] + f * (this.py[i + 1] - this.py[i]) };
    };
    const lo = Math.min(ta, tb); const hi = Math.max(ta, tb);
    const A = pointAt(lo); const B = pointAt(hi);
    const pts = [[unprojLat(A.y), unprojLon(A.x)]];
    for (let i = A.i + 1; i <= B.i; i++) pts.push([unprojLat(this.py[i]), unprojLon(this.px[i])]);
    pts.push([unprojLat(B.y), unprojLon(B.x)]);
    return ta <= tb ? pts : pts.reverse();
  }
}

/** Reusable Dijkstra over a CSR graph { start, to, time } with optional predecessor arcs. */
export class Dijkstra {
  constructor(nV) {
    this.dist = new Float64Array(nV).fill(Infinity);
    this.pred = new Int32Array(nV).fill(-1);
    this.touched = new Int32Array(1024);
    this.nTouched = 0;
    this.heap = new MinHeap(4096);
  }

  reset() {
    for (let i = 0; i < this.nTouched; i++) { this.dist[this.touched[i]] = Infinity; this.pred[this.touched[i]] = -1; }
    this.nTouched = 0;
    this.heap.clear();
  }

  touch(v) {
    if (this.nTouched === this.touched.length) { const x = new Int32Array(this.touched.length * 2); x.set(this.touched); this.touched = x; }
    this.touched[this.nTouched++] = v;
  }

  /** sources: array of [vertex, time]; visit(v, t) is called once per settled vertex. */
  run(csr, sources, maxT, visit = null) {
    this.reset();
    const { dist, pred, heap } = this;
    const { start, to, time } = csr;
    for (const [v, t] of sources) {
      if (t > maxT || t >= dist[v]) continue;
      if (dist[v] === Infinity) this.touch(v);
      dist[v] = t; pred[v] = -1;
      heap.push(t, v);
    }
    while (heap.size > 0) {
      const t = heap.topKey; const v = heap.topVal;
      heap.pop();
      if (t > dist[v]) continue;
      if (visit) visit(v, t);
      for (let a = start[v]; a < start[v + 1]; a++) {
        const w = to[a];
        const nt = t + time[a];
        if (nt > maxT || nt >= dist[w]) continue;
        if (dist[w] === Infinity) this.touch(w);
        dist[w] = nt; pred[w] = a;
        heap.push(nt, w);
      }
    }
  }
}

/** Builds CSR adjacency from directed arcs (from, to, time, base edge, ta, tb). */
export function buildCsr(nV, arcs) {
  const n = arcs.from.length;
  const start = new Int32Array(nV + 1);
  for (let i = 0; i < n; i++) start[arcs.from[i] + 1]++;
  for (let i = 1; i <= nV; i++) start[i] += start[i - 1];
  const pos = start.slice(0, nV);
  const to = new Int32Array(n); const time = new Float32Array(n); const from = new Int32Array(n);
  const base = new Int32Array(n); const ta = new Float32Array(n); const tb = new Float32Array(n); const kind = new Uint8Array(n);
  const orig = arcs.orig ? new Int32Array(n) : null;
  for (let i = 0; i < n; i++) {
    const p = pos[arcs.from[i]]++;
    from[p] = arcs.from[i]; to[p] = arcs.to[i]; time[p] = arcs.time[i];
    base[p] = arcs.base[i]; ta[p] = arcs.ta[i]; tb[p] = arcs.tb[i]; kind[p] = arcs.kind[i];
    if (orig) orig[p] = arcs.orig[i];
  }
  return orig ? { start, to, time, from, base, ta, tb, kind, orig } : { start, to, time, from, base, ta, tb, kind };
}

/** Reverse CSR: arcs with from/to swapped (for "time to reach target" searches); `orig` maps to forward arc indices. */
export function reverseCsr(nV, csr) {
  const orig = new Int32Array(csr.to.length);
  for (let i = 0; i < orig.length; i++) orig[i] = i;
  return buildCsr(nV, { from: csr.to, to: csr.from, time: csr.time, base: csr.base, ta: csr.tb, tb: csr.ta, kind: csr.kind, orig });
}

export const ARC = { STREET: 0, LINK: 1, PATHWAY: 2, METRO_FALLBACK: 3 };
