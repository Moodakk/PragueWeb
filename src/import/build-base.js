import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildWalkNetwork } from './walk-network.js';
import { importRuian } from './ruian-import.js';
import { FLAG } from './osm-tags.js';
import { SegmentIndex } from '../engine/walkgraph.js';
import { projX, projY, unprojLat, unprojLon, geometryContains, geometryBBox, simplifyGeometry } from '../util/geo.js';
import { streetKey } from '../util/text.js';
import { saveBin, saveJson } from '../util/binio.js';
import { log, timer } from '../util/log.js';

/** Deterministic, spatially spread choice of k points (farthest-point start, then two medoid refinements). */
export function spreadSample(ids, k, xs, ys) {
  const n = ids.length;
  if (n <= k) return ids.slice();
  let cx = 0; let cy = 0;
  for (const i of ids) { cx += xs[i]; cy += ys[i]; }
  cx /= n; cy /= n;
  const d2 = (a, x, y) => (xs[a] - x) ** 2 + (ys[a] - y) ** 2;
  let first = ids[0];
  for (const i of ids) if (d2(i, cx, cy) < d2(first, cx, cy)) first = i;
  let chosen = [first];
  const minD = new Float64Array(n);
  ids.forEach((i, j) => { minD[j] = d2(i, xs[first], ys[first]); });
  while (chosen.length < k) {
    let bj = -1;
    for (let j = 0; j < n; j++) if (bj < 0 || minD[j] > minD[bj]) bj = j;
    const c = ids[bj];
    chosen.push(c);
    ids.forEach((i, j) => { const d = d2(i, xs[c], ys[c]); if (d < minD[j]) minD[j] = d; });
  }
  for (let iter = 0; iter < 2; iter++) {
    const sx = new Float64Array(k); const sy = new Float64Array(k); const cnt = new Int32Array(k);
    const owner = new Int32Array(n);
    ids.forEach((i, j) => {
      let b = 0;
      for (let c = 1; c < k; c++) if (d2(i, xs[chosen[c]], ys[chosen[c]]) < d2(i, xs[chosen[b]], ys[chosen[b]])) b = c;
      owner[j] = b; sx[b] += xs[i]; sy[b] += ys[i]; cnt[b]++;
    });
    const next = chosen.slice();
    for (let c = 0; c < k; c++) {
      if (!cnt[c]) continue;
      const mx = sx[c] / cnt[c]; const my = sy[c] / cnt[c];
      let best = -1;
      ids.forEach((i, j) => { if (owner[j] === c && (best < 0 || d2(i, mx, my) < d2(best, mx, my))) best = i; });
      next[c] = best;
    }
    if (new Set(next).size === k) chosen = next;
  }
  return chosen.sort((a, b) => a - b);
}

function fileStamp(file) {
  const st = fs.statSync(file);
  return { file: path.basename(file), size: st.size, modified: st.mtime.toISOString() };
}

/**
 * Builds the static "base": walk network, address points with street snaps, districts and the zone grid.
 */
export async function buildBase(cfg, { pbfFile, ruianFile, momcFile, outRoot }) {
  const done = timer('base build');
  const ru = await importRuian(ruianFile, { obec: cfg.sources.ruianPragueFile });
  const A = ru.addr;
  const nA = A.adm.length;
  const clinicIdx = A.adm.indexOf(cfg.clinic.admCode);
  if (clinicIdx < 0) throw new Error(`Clinic address ADM ${cfg.clinic.admCode} not found in RÚIAN`);
  const clinic = { adm: cfg.clinic.admCode, lat: A.lat[clinicIdx], lon: A.lon[clinicIdx], addressIndex: clinicIdx };

  const net = await buildWalkNetwork(pbfFile, { bbox: cfg.clipBBox, focus: { lat: clinic.lat, lon: clinic.lon, radius: 300 } });
  const g = net.graph;
  const idx = new SegmentIndex(g);
  log('segment index ready');

  // districts (MOMC)
  const momcGeo = JSON.parse(fs.readFileSync(momcFile, 'utf8'));
  const districts = momcGeo.features
    .map((f) => ({ kod: Number(f.properties.kod), nazev: f.properties.nazev, geometry: f.geometry }))
    .sort((a, b) => a.nazev.localeCompare(b.nazev, 'cs'));
  const distIndex = new Map(districts.map((d, i) => [d.kod, i]));
  for (const m of ru.momc) if (!distIndex.has(m.kod)) throw new Error(`MOMC ${m.kod} (${m.nazev}) from RÚIAN missing in boundaries`);
  for (const d of districts) {
    d.bbox = geometryBBox(d.geometry);
    d.obvod = ru.momc.find((m) => m.kod === d.kod)?.obvod ?? null;
  }
  const aDist = new Int16Array(nA);
  for (let i = 0; i < nA; i++) aDist[i] = distIndex.get(A.momc[i]);

  // snap addresses to the street network
  const tSnap = timer('address snapping');
  const nameKey = net.names.map((n) => streetKey(n));
  const aEdge = new Int32Array(nA).fill(-1); const aT = new Float32Array(nA); const aSnap = new Float32Array(nA);
  const bad = FLAG.VIRTUAL | FLAG.TUNNEL | FLAG.INDOOR | FLAG.PLATFORM;
  const okEdge = (e) => (g.eFlags[e] & bad) === 0;
  const maxSnap = cfg.snap.maxDistanceMeters;
  let named = 0; let failed = 0;
  for (let i = 0; i < nA; i++) {
    const near = idx.nearest(A.lat[i], A.lon[i], maxSnap, okEdge);
    if (!near) { failed++; continue; }
    let pick = near;
    if (A.street[i] >= 0) {
      const key = streetKey(ru.streets[A.street[i]]);
      const lim = Math.min(maxSnap, near.dist + cfg.snap.namedStreetSlackMeters);
      const alt = idx.nearest(A.lat[i], A.lon[i], lim, (e) => okEdge(e) && g.eName[e] >= 0 && nameKey[g.eName[e]] === key);
      if (alt) { pick = alt; named++; }
    }
    aEdge[i] = pick.edge; aT[i] = pick.t; aSnap[i] = pick.dist;
  }
  tSnap(`${nA - failed} snapped (${named} to their own street), ${failed} without a street within ${maxSnap} m`);

  // zone grid
  const size = cfg.grid.cellSizeMeters;
  const xs = new Float64Array(nA); const ys = new Float64Array(nA);
  for (let i = 0; i < nA; i++) { xs[i] = projX(A.lon[i]); ys[i] = projY(A.lat[i]); }
  const cellKey = (ix, iy) => `${ix}_${iy}`;
  const cells = new Map();
  const getCell = (ix, iy) => {
    const k = cellKey(ix, iy);
    let c = cells.get(k);
    if (!c) { c = { ix, iy, addrs: [], inside: false }; cells.set(k, c); }
    return c;
  };
  for (let i = 0; i < nA; i++) getCell(Math.floor(xs[i] / size), Math.floor(ys[i] / size)).addrs.push(i);
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const d of districts) {
    minX = Math.min(minX, projX(d.bbox[0])); maxX = Math.max(maxX, projX(d.bbox[2]));
    minY = Math.min(minY, projY(d.bbox[1])); maxY = Math.max(maxY, projY(d.bbox[3]));
  }
  for (let iy = Math.floor(minY / size); iy <= Math.floor(maxY / size); iy++) {
    for (let ix = Math.floor(minX / size); ix <= Math.floor(maxX / size); ix++) {
      const lat = unprojLat((iy + 0.5) * size); const lon = unprojLon((ix + 0.5) * size);
      const inside = districts.some((d) => lon >= d.bbox[0] && lon <= d.bbox[2] && lat >= d.bbox[1] && lat <= d.bbox[3] && geometryContains(d.geometry, lon, lat));
      if (inside) getCell(ix, iy).inside = true;
      else { const c = cells.get(cellKey(ix, iy)); if (c) c.inside = false; }
    }
  }
  const cellList = [...cells.values()].sort((a, b) => a.iy - b.iy || a.ix - b.ix);
  const nC = cellList.length;
  const cIx = new Int32Array(nC); const cIy = new Int32Array(nC); const cAddr = new Int32Array(nC);
  const cFlags = new Uint8Array(nC); // 1 = no address, 2 = addresses but none snapped, 4 = centre inside Prague
  const sampleAddr = []; const sampleCell = []; const sampleKind = [];
  const cSampleStart = new Int32Array(nC + 1);
  const perDistrict = new Int32Array(districts.length);
  cellList.forEach((c, ci) => {
    cIx[ci] = c.ix; cIy[ci] = c.iy; cAddr[ci] = c.addrs.length;
    if (c.inside) cFlags[ci] |= 4;
    cSampleStart[ci] = sampleAddr.length;
    if (!c.addrs.length) { cFlags[ci] |= 1; return; }
    const ok = c.addrs.filter((i) => aEdge[i] >= 0);
    if (!ok.length) { cFlags[ci] |= 2; return; }
    for (const i of spreadSample(ok, cfg.grid.samplesPerCell, xs, ys)) {
      sampleAddr.push(i); sampleCell.push(ci); sampleKind.push(0); perDistrict[aDist[i]]++;
    }
  });
  cSampleStart[nC] = sampleAddr.length;
  const zoneSamples = sampleAddr.length;
  // make sure every district has enough points of its own
  const chosen = new Set(sampleAddr);
  const minPerDistrict = cfg.grid.samplesPerCell;
  const cellOf = new Map(cellList.map((c, ci) => [cellKey(c.ix, c.iy), ci]));
  districts.forEach((d, di) => {
    if (perDistrict[di] >= minPerDistrict) return;
    const pool = [];
    for (let i = 0; i < nA; i++) if (aDist[i] === di && aEdge[i] >= 0 && !chosen.has(i)) pool.push(i);
    for (const i of spreadSample(pool, minPerDistrict - perDistrict[di], xs, ys)) {
      sampleAddr.push(i); sampleCell.push(cellOf.get(cellKey(Math.floor(xs[i] / size), Math.floor(ys[i] / size)))); sampleKind.push(1);
      perDistrict[di]++;
    }
    d.supplemented = true;
  });
  const emptyDistricts = districts.filter((d, di) => perDistrict[di] === 0).map((d) => d.nazev);
  log(`grid: ${nC} cells (${cellList.filter((c) => c.addrs.length).length} with addresses), ${zoneSamples} zone samples + ${sampleAddr.length - zoneSamples} district supplements`);
  if (emptyDistricts.length) log(`WARNING districts without sample points: ${emptyDistricts.join(', ')}`);

  const distOut = districts.map((d, di) => ({
    kod: d.kod, nazev: d.nazev, obvod: d.obvod, bbox: d.bbox, samples: perDistrict[di], supplemented: !!d.supplemented,
    addresses: 0, geometry: d.geometry, display: simplifyGeometry(d.geometry, 8),
  }));
  for (let i = 0; i < nA; i++) distOut[aDist[i]].addresses++;

  const hash = crypto.createHash('sha1');
  for (const f of [pbfFile, ruianFile, momcFile]) hash.update(JSON.stringify(fileStamp(f)));
  const id = `base-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${hash.digest('hex').slice(0, 8)}`;
  const dir = path.join(outRoot, id);
  saveBin(path.join(dir, 'base.bin'), {
    vLat: g.vLat, vLon: g.vLon, eFrom: g.eFrom, eTo: g.eTo, eLen: g.eLen, eName: g.eName, eCls: g.eCls, eFlags: g.eFlags,
    eGeoStart: g.eGeoStart, gLat: g.gLat, gLon: g.gLon,
    aAdm: A.adm, aLat: A.lat, aLon: A.lon, aDist, aStreet: A.street, aPart: A.part, aEv: A.ev, aCp: A.cp, aCo: A.co,
    aCoChar: A.coChar, aPsc: A.psc, aEdge, aT, aSnap,
    cIx, cIy, cAddr, cFlags, cSampleStart,
    sAddr: Int32Array.from(sampleAddr), sCell: Int32Array.from(sampleCell), sKind: Uint8Array.from(sampleKind),
  }, { id });
  saveJson(path.join(dir, 'base.json'), {
    id,
    created: new Date().toISOString(),
    sources: { osm: fileStamp(pbfFile), ruian: { ...fileStamp(ruianFile), entry: path.basename(ru.source) }, momc: fileStamp(momcFile) },
    cellSize: size,
    clinic,
    osmNames: net.names,
    streets: ru.streets,
    parts: ru.parts,
    districts: distOut,
    osmEntrances: net.entrances,
    stats: {
      ...net.stats,
      addresses: nA,
      addressesSkipped: ru.skipped,
      addressesSnapped: nA - failed,
      addressesSnappedToOwnStreet: named,
      cells: nC,
      cellsWithAddresses: cellList.filter((c) => c.addrs.length).length,
      cellsNoAddress: cellList.filter((c) => !c.addrs.length).length,
      cellsDataGap: [...cFlags].filter((f) => f & 2).length,
      zoneSamples,
      districtSupplements: sampleAddr.length - zoneSamples,
      districts: districts.length,
      districtsWithoutSamples: emptyDistricts,
    },
  });
  done(id);
  return { id, dir };
}
