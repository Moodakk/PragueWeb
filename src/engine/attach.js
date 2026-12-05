import { edgeSeconds } from './walkgraph.js';

/** Piece of base edge e (between consecutive split points of the version graph) containing fraction t. */
export function findPiece(g, split, e, t) {
  let tA = 0; let vA = g.eFrom[e]; let tB = 1; let vB = g.eTo[e];
  for (let i = split.start[e]; i < split.start[e + 1]; i++) {
    if (split.t[i] <= t) { tA = split.t[i]; vA = split.v[i]; } else { tB = split.t[i]; vB = split.v[i]; break; }
  }
  return { tA, vA, tB, vB };
}

/** Dijkstra sources [[vertex, seconds]] for a point snapped to base edge e at fraction t, snapDist meters off the street. */
export function pointSources(g, split, cfg, e, t, snapDist) {
  const { tA, vA, tB, vB } = findPiece(g, split, e, t);
  const link = snapDist / cfg.walkSpeedMps;
  const len = g.eLen[e]; const fl = g.eFlags[e];
  const out = [[vA, link + edgeSeconds(len * Math.max(0, t - tA), fl, cfg)]];
  if (vB !== vA) out.push([vB, link + edgeSeconds(len * Math.max(0, tB - t), fl, cfg)]);
  return out;
}
