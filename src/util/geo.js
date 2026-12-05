import proj4 from 'proj4';

const KROVAK = '+proj=krovak +lat_0=49.5 +lon_0=24.83333333333333 +alpha=30.28813972222222 +k=0.9999 '
  + '+x_0=0 +y_0=0 +ellps=bessel +towgs84=570.8,85.7,462.8,4.998,1.587,5.261,3.56 +units=m +no_defs';
proj4.defs('EPSG:5514', KROVAK);
const toWgs = proj4('EPSG:5514', 'EPSG:4326');

const R = 6371008.8;
const RAD = Math.PI / 180;

export function haversine(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Equirectangular projection around Prague (meters); accurate to ~0.1 % within the city. */
export const LAT0 = 50.08;
export const KX = (Math.PI / 180) * R * Math.cos(LAT0 * RAD);
export const KY = (Math.PI / 180) * R;
export const projX = (lon) => (lon - 14.42) * KX;
export const projY = (lat) => (lat - LAT0) * KY;
export const unprojLon = (x) => x / KX + 14.42;
export const unprojLat = (y) => y / KY + LAT0;

/** Squared distance from P to segment AB plus the projection parameter t in [0,1]. */
export function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return { d2: qx * qx + qy * qy, t };
}

/** S-JTSK (positive Y, X as published by RÚIAN) -> [lat, lon]. */
export function sjtskToWgs(Y, X) {
  const [lon, lat] = toWgs.forward([-Y, -X]);
  return [lat, lon];
}

/** [lat, lon] -> S-JTSK positive [Y, X]. */
export function wgsToSjtsk(lat, lon) {
  const [x, y] = toWgs.inverse([lon, lat]);
  return [-x, -y];
}

function ringContains(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0]; const yi = ring[i][1];
    const xj = ring[j][0]; const yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** GeoJSON Polygon/MultiPolygon contains (lon, lat). */
export function geometryContains(geom, lon, lat) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  for (const poly of polys) {
    if (!ringContains(poly[0], lon, lat)) continue;
    let hole = false;
    for (let h = 1; h < poly.length; h++) if (ringContains(poly[h], lon, lat)) { hole = true; break; }
    if (!hole) return true;
  }
  return false;
}

export function geometryBBox(geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const poly of polys) for (const [x, y] of poly[0]) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

/** Douglas–Peucker on [[lat, lon], ...] with tolerance in meters; keeps endpoints. */
export function simplifyLatLon(points, tolerance) {
  const n = points.length;
  if (n <= 2) return points.slice();
  const xs = points.map((p) => projX(p[1]));
  const ys = points.map((p) => projY(p[0]));
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const tol2 = tolerance * tolerance;
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = -1; let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const { d2 } = segDist2(xs[i], ys[i], xs[a], ys[a], xs[b], ys[b]);
      if (d2 > maxD) { maxD = d2; idx = i; }
    }
    if (idx !== -1 && maxD > tol2) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i]);
  return out;
}

export function simplifyGeometry(geom, tolerance, digits = 5) {
  const f = 10 ** digits;
  const r = (v) => Math.round(v * f) / f;
  const ring = (rg) => {
    const s = simplifyLatLon(rg.map(([x, y]) => [y, x]), tolerance).map(([y, x]) => [r(x), r(y)]);
    return s.length >= 4 ? s : rg.map(([x, y]) => [r(x), r(y)]);
  };
  if (geom.type === 'Polygon') return { type: 'Polygon', coordinates: geom.coordinates.map(ring) };
  return { type: 'MultiPolygon', coordinates: geom.coordinates.map((p) => p.map(ring)) };
}

export const round = (v, digits = 6) => Math.round(v * 10 ** digits) / 10 ** digits;
