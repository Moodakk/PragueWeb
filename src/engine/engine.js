import fs from 'node:fs';
import path from 'node:path';
import { loadBin, loadJson } from '../util/binio.js';
import { SegmentIndex, Dijkstra, ARC } from './walkgraph.js';
import { findPiece, pointSources } from './attach.js';
import { buildTimetable } from './timetable.js';
import { runRaptor } from './raptor.js';
import { evaluateOrigin, closestOrigin, normalizeLimits } from './evaluate.js';
import { describeJourney } from './journey.js';
import { addressLabel } from '../import/ruian-import.js';
import { FLAG } from '../import/osm-tags.js';
import { normalizeText, searchKey } from '../util/text.js';
import { projX, projY, haversine, geometryContains } from '../util/geo.js';
import { ymdToInt, parseTime, defaultQueryDate, zonedNow, hhmm, addDays } from '../util/time.js';

const ATTACH_PATHWAYS = 2;
const ATTACH_METRO_ENTRANCES = 3;

/** Small LRU map. */
export class Lru {
  constructor(max) { this.max = Math.max(1, max); this.map = new Map(); }
  get(k) {
    const v = this.map.get(k);
    if (v !== undefined) { this.map.delete(k); this.map.set(k, v); }
    return v;
  }
  set(k, v) {
    this.map.delete(k); this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  clear() { this.map.clear(); }
  get size() { return this.map.size; }
}

/** Active version from data/current.json, or the newest built version as a fallback. */
export function findCurrent(cfg) {
  const ok = (id) => id && fs.existsSync(path.join(cfg.paths.versions, id, 'version.bin'))
    && fs.existsSync(path.join(cfg.paths.versions, id, 'version.json'));
  const cur = loadJson(cfg.paths.current, null);
  if (cur && ok(cur.version)) return cur;
  if (!fs.existsSync(cfg.paths.versions)) return null;
  const list = fs.readdirSync(cfg.paths.versions).filter((d) => d.startsWith('v-') && ok(d))
    .map((d) => ({ d, t: fs.statSync(path.join(cfg.paths.versions, d, 'version.json')).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return list.length ? { version: list[0].d, fallback: true } : null;
}

/**
 * Routing engine over one timetable version: loads the walk graph, the GTFS timetable and the address base,
 * answers route queries for addresses, map points and stop groups, keeps RAPTOR profiles in an LRU cache.
 */
export class Engine {
  constructor(cfg, versionId) {
    const vDir = path.join(cfg.paths.versions, versionId);
    const VJ = loadJson(path.join(vDir, 'version.json'));
    const bDir = path.join(cfg.paths.bases, VJ.baseId);
    this.cfg = cfg;
    this.id = versionId;
    this.dir = vDir;
    this.VJ = VJ;
    this.G = loadBin(path.join(vDir, 'gtfs.bin'));
    this.V = loadBin(path.join(vDir, 'version.bin'));
    this.B = loadBin(path.join(bDir, 'base.bin'));
    this.BJ = loadJson(path.join(bDir, 'base.json'));
    this.idx = new SegmentIndex(this.B);
    this.csr = { start: this.V.csrStart, to: this.V.csrTo, time: this.V.csrTime };
    this.dj = new Dijkstra(this.V.vLat.length);
    this.split = { start: this.V.splitStart, t: this.V.splitT, v: this.V.splitV };
    this.nPhys = this.G.physLat.length;
    this.profiles = new Lru(4);
    this.cache = new Lru(cfg.cache?.memoryEntries ?? 12);

    const m = this.G.meta;
    const calFrom = m.serviceBaseDate; const calTo = addDays(m.serviceBaseDate, m.serviceNumDays - 1);
    const fi = VJ.gtfs?.feedInfo ?? {};
    this.validFrom = Math.max(calFrom, Number(fi.start) || calFrom);
    this.validTo = Math.min(calTo, Number(fi.end) || calTo);

    const B = this.B;
    this.addrStrings = { streets: this.BJ.streets, parts: this.BJ.parts, momcName: (d) => this.BJ.districts[d]?.nazev ?? '' };
    this.addrView = { street: B.aStreet, part: B.aPart, ev: B.aEv, cp: B.aCp, co: B.aCo, coChar: B.aCoChar, momc: B.aDist };
    this.buildAddressGrid();
    this.buildCellInfo();
    this.entrances = new Map();
    for (let s = 0; s < this.G.stopType.length; s++) {
      if (this.G.stopType[s] !== 2 || this.G.stopParent[s] < 0) continue;
      const v = this.V.stopVertex[s];
      if (v < 0 || !this.hasLink(v)) continue;
      const st = this.G.stopParent[s];
      if (!this.entrances.has(st)) this.entrances.set(st, []);
      this.entrances.get(st).push(s);
    }
  }

  ctx() {
    const { G, V, VJ, B, BJ, idx, dj, csr, cfg } = this;
    return { G, V, VJ, B, BJ, idx, dj, csr, cfg };
  }

  hasLink(v) {
    for (let a = this.V.csrStart[v]; a < this.V.csrStart[v + 1]; a++) if (this.V.csrKind[a] === ARC.LINK) return true;
    return false;
  }

  // ---------------------------------------------------------------- addresses

  buildAddressGrid() {
    const B = this.B; const n = B.aLat.length; const cs = 100;
    this.aGrid = new Map();
    for (let i = 0; i < n; i++) {
      const k = `${Math.floor(projX(B.aLon[i]) / cs)}_${Math.floor(projY(B.aLat[i]) / cs)}`;
      let l = this.aGrid.get(k);
      if (!l) { l = []; this.aGrid.set(k, l); }
      l.push(i);
    }
  }

  nearestAddress(lat, lon, maxDist) {
    const cs = 100; const cx = Math.floor(projX(lon) / cs); const cy = Math.floor(projY(lat) / cs);
    const r = Math.ceil(maxDist / cs);
    let best = -1; let bd = maxDist;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      for (const i of this.aGrid.get(`${cx + dx}_${cy + dy}`) ?? []) {
        const d = haversine(lat, lon, this.B.aLat[i], this.B.aLon[i]);
        if (d < bd || (d === bd && best >= 0 && i < best)) { bd = d; best = i; }
      }
    }
    return best;
  }

  addressLabel(i) { return addressLabel(this.addrView, i, this.addrStrings); }

  addressIndexByAdm(adm) {
    const a = this.B.aAdm; let lo = 0; let hi = a.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m] === adm) return m; if (a[m] < adm) lo = m + 1; else hi = m - 1; }
    return -1;
  }

  /** Per-cell names: most frequent part of the city, district and streets among the cell's addresses. */
  buildCellInfo() {
    const B = this.B; const BJ = this.BJ; const size = BJ.cellSize;
    const nC = B.cIx.length;
    const cellOf = new Map();
    for (let c = 0; c < nC; c++) cellOf.set(`${B.cIx[c]}_${B.cIy[c]}`, c);
    const parts = Array.from({ length: nC }, () => new Map());
    const dists = Array.from({ length: nC }, () => new Map());
    const streets = Array.from({ length: nC }, () => new Map());
    const inc = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
    for (let i = 0; i < B.aLat.length; i++) {
      const c = cellOf.get(`${Math.floor(projX(B.aLon[i]) / size)}_${Math.floor(projY(B.aLat[i]) / size)}`);
      if (c === undefined) continue;
      inc(parts[c], B.aPart[i]); inc(dists[c], B.aDist[i]);
      if (B.aStreet[i] >= 0) inc(streets[c], B.aStreet[i]);
    }
    const top = (m, k) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, k).map((e) => e[0]);
    this.cellInfo = Array.from({ length: nC }, (_, c) => {
      const d = top(dists[c], 3);
      return {
        part: parts[c].size ? BJ.parts[top(parts[c], 1)[0]] : null,
        district: d.length ? d[0] : -1,
        districts: d,
        streets: top(streets[c], 3).map((s) => BJ.streets[s]),
      };
    });
  }

  // ---------------------------------------------------------------- queries

  defaultDate(T = parseTime(this.cfg.defaults.arrivalTime)) {
    return defaultQueryDate(this.validFrom, this.validTo, T, zonedNow(this.cfg.timezone));
  }

  /** Validates query parameters; returns { date, T, lim, key } or { error }. */
  query(q = {}) {
    const lim = normalizeLimits(this.cfg, q);
    const T = q.time ? parseTime(q.time) : parseTime(this.cfg.defaults.arrivalTime);
    if (T === null || T < 0 || T >= 86400) return { error: 'bad_time', message: 'Невірний час прибуття (очікується ГГ:ХХ).' };
    const date = q.date ? ymdToInt(q.date) : this.defaultDate(T);
    if (date === null) return { error: 'bad_date', message: 'Невірна дата (очікується РРРР-ММ-ДД).' };
    if (date < this.validFrom || date > this.validTo) {
      return { error: 'out_of_range', date, validFrom: this.validFrom, validTo: this.validTo, message: 'Дата поза періодом дії розкладу.' };
    }
    return { date, T, lim, key: `${this.id}|${date}|${T}|${lim.maxMinutes}|${lim.maxTransfers}|${lim.sort}` };
  }

  /** RAPTOR profile towards the clinic for arrivals in [T − window, T] on `date`. */
  profile(date, T) {
    const key = `${date}|${T}`;
    let p = this.profiles.get(key);
    if (p) return p;
    const cfg = this.cfg;
    const span = cfg.limits.maxMinutesUpperBound * 60;
    const lo = Math.max(0, T - cfg.arrivalWindowMinutes * 60);
    const t0 = Date.now();
    const tt = buildTimetable(this.G, date, { fromSec: lo - span, toSec: T, blockMaxLayover: cfg.blockMaxLayoverMinutes * 60 });
    const t1 = Date.now();
    const R = runRaptor(tt, this.V, { T, lo, maxVehicles: cfg.maxVehicles, maxRideSeconds: span - cfg.boardingBufferSeconds });
    p = { date, T, tt, R, ms: { timetable: t1 - t0, raptor: Date.now() - t1 } };
    this.profiles.set(key, p);
    return p;
  }

  // ---------------------------------------------------------------- origins

  okEdge(e) {
    return (this.B.eFlags[e] & (FLAG.VIRTUAL | FLAG.TUNNEL | FLAG.INDOOR | FLAG.PLATFORM)) === 0;
  }

  /** Stops reachable on foot (served physical stops, rounded seconds) and the walk-only time to the clinic. */
  access(sources) {
    const { V, VJ, cfg } = this;
    const physV0 = VJ.physV0; const nPhys = this.nPhys;
    const stops = []; const times = [];
    this.dj.run(this.csr, sources, cfg.maxAccessWalkMinutes * 60, (v, t) => {
      const p = v - physV0;
      if (p >= 0 && p < nPhys && V.physModes[p] !== 0) { stops.push(p); times.push(Math.round(t)); }
    });
    let best = Infinity;
    for (const [v, t] of sources) best = Math.min(best, t + V.clinicDist[v]);
    return {
      stops: Int32Array.from(stops), times: Float32Array.from(times),
      walkOnly: best <= cfg.maxWalkOnlyMinutes * 60 ? Math.round(best) : Infinity,
    };
  }

  snapInfo(e, t) {
    const [lat, lon] = this.idx.slice(e, t, t)[0];
    return { edge: e, t, lat, lon, ...findPiece(this.B, this.split, e, t) };
  }

  addressInfo(i) {
    const B = this.B;
    const d = B.aDist[i];
    const label = this.addressLabel(i);
    return {
      kind: 'address', adm: B.aAdm[i], index: i, label,
      lat: B.aLat[i], lon: B.aLon[i], district: this.BJ.districts[d]?.nazev ?? null, districtIndex: d,
      part: this.BJ.parts[B.aPart[i]] ?? null, psc: B.aPsc[i] || null,
      // IDOS finds "Ulice 12/3, Praha", but not addresses without a street or with an evidence number.
      idosPlace: B.aStreet[i] >= 0 && !B.aEv[i] ? `${label.split(',')[0]}, Praha` : null,
    };
  }

  originFromAddress(i, { withAccess = true } = {}) {
    const B = this.B;
    if (!(i >= 0 && i < B.aAdm.length)) return { error: 'not_found', message: 'Адресу не знайдено.' };
    const info = this.addressInfo(i);
    const e = B.aEdge[i];
    if (e < 0) return { ...info, error: 'no_street', message: 'Біля адреси немає пішохідної мережі в межах 150 м.' };
    const sources = pointSources(B, this.split, this.cfg, e, B.aT[i], B.aSnap[i]);
    const o = { ...info, snapDistance: Math.round(B.aSnap[i]), snap: this.snapInfo(e, B.aT[i]), sources };
    if (withAccess) o.access = this.access(sources);
    return o;
  }

  /** Zone sample: address origin with the precomputed access list of the version (identical to the ranking). */
  originFromSample(s) {
    const { V, B } = this;
    const o = this.originFromAddress(B.sAddr[s], { withAccess: false });
    if (o.error) return o;
    o.sample = s;
    o.access = {
      stops: V.accStop.subarray(V.accStart[s], V.accStart[s + 1]),
      times: V.accTime.subarray(V.accStart[s], V.accStart[s + 1]),
      walkOnly: V.sampleWalkOnly[s],
    };
    return o;
  }

  /** Map click: the nearest building within 60 m, otherwise the point itself snapped to the nearest street. */
  originFromPoint(lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { error: 'bad_point', message: 'Невірні координати.' };
    const ai = this.nearestAddress(lat, lon, 60);
    if (ai >= 0) {
      const o = this.originFromAddress(ai);
      if (!o.error) { o.picked = { lat, lon }; o.fromClick = true; return o; }
    }
    const near = this.idx.nearest(lat, lon, this.cfg.snap.maxDistanceMeters, (e) => this.okEdge(e));
    if (!near) return { error: 'no_street', message: 'Поблизу точки немає вулиці чи пішохідної стежки (150 м).' };
    const B = this.B;
    const street = B.eName[near.edge] >= 0 ? this.BJ.osmNames[B.eName[near.edge]] : null;
    let d = -1;
    for (let k = 0; k < this.BJ.districts.length; k++) {
      const dd = this.BJ.districts[k];
      if (lon >= dd.bbox[0] && lon <= dd.bbox[2] && lat >= dd.bbox[1] && lat <= dd.bbox[3] && geometryContains(dd.geometry, lon, lat)) { d = k; break; }
    }
    const sources = pointSources(B, this.split, this.cfg, near.edge, near.t, near.dist);
    return {
      kind: 'point', label: street ? `Точка на карті біля вулиці ${street}` : 'Точка на карті', street,
      lat, lon, district: d >= 0 ? this.BJ.districts[d].nazev : null, districtIndex: d, part: null,
      snapDistance: Math.round(near.dist), snap: this.snapInfo(near.edge, near.t), sources, access: this.access(sources),
    };
  }

  groupSources(gi) {
    const { V, VJ } = this;
    const out = new Map();
    for (let k = V.gmStart[gi]; k < V.gmStart[gi + 1]; k++) {
      const p = V.gmStop[k];
      const at = V.physAttach[p];
      if ((at === ATTACH_PATHWAYS || at === ATTACH_METRO_ENTRANCES) && V.physStation[p] >= 0) {
        for (const s of this.entrances.get(V.physStation[p]) ?? []) out.set(V.stopVertex[s], 0);
      } else if (V.csrStart[VJ.physV0 + p + 1] > V.csrStart[VJ.physV0 + p]) out.set(VJ.physV0 + p, 0);
    }
    return [...out.entries()];
  }

  originFromGroup(gi) {
    const { V, VJ } = this;
    if (!(gi >= 0 && gi < VJ.groups.length)) return { error: 'not_found', message: 'Зупинку не знайдено.' };
    const g = VJ.groups[gi]; const d = V.groupDist[gi];
    return {
      kind: 'stop', group: gi, label: g.name, lines: g.lines, lat: V.groupLat[gi], lon: V.groupLon[gi],
      district: d >= 0 ? this.BJ.districts[d].nazev : null, districtIndex: d, part: null, idosPlace: g.name,
      sources: this.groupSources(gi),
      access: {
        stops: V.gaStop.subarray(V.gaStart[gi], V.gaStart[gi + 1]),
        times: V.gaTime.subarray(V.gaStart[gi], V.gaStart[gi + 1]),
        walkOnly: V.groupWalkOnly[gi],
      },
    };
  }

  origin(spec) {
    if (spec.sample !== undefined && spec.sample !== null && spec.sample !== '') {
      const s = Number(spec.sample);
      if (!(Number.isInteger(s) && s >= 0 && s < this.B.sAddr.length)) return { error: 'not_found', message: 'Точку зони не знайдено.' };
      return this.originFromSample(s);
    }
    if (spec.adm) return this.originFromAddress(this.addressIndexByAdm(Number(spec.adm)));
    if (spec.group !== undefined && spec.group !== null && spec.group !== '') return this.originFromGroup(Number(spec.group));
    if (spec.lat !== undefined && spec.lon !== undefined) return this.originFromPoint(Number(spec.lat), Number(spec.lon));
    return { error: 'no_origin', message: 'Не вказано адресу, точку чи зупинку.' };
  }

  // ---------------------------------------------------------------- routes

  /** Best routes of an origin under the query limits (main by the chosen sort, alternative by the other one). */
  route(spec, q) {
    const Q = typeof q?.key === 'string' ? q : this.query(q);
    if (Q.error) return Q;
    const origin = this.origin(spec);
    if (origin.error) return { query: this.publicQuery(Q), origin: publicOrigin(origin), error: origin.error, message: origin.message };
    return this.routeFor(origin, Q);
  }

  routeFor(origin, Q) {
    const prof = this.profile(Q.date, Q.T);
    const { stops, times, walkOnly } = origin.access;
    const out = { version: this.id, query: this.publicQuery(Q), origin: publicOrigin(origin), main: null, alt: null, accessStops: stops.length };
    const opts = { date: Q.date, deadline: Q.T };
    const ctx = this.ctx();
    const res = evaluateOrigin(prof.R, stops, times, 0, stops.length, walkOnly, Q.lim);
    const main = res[Q.lim.sort];
    const other = res[Q.lim.sort === 'transfers' ? 'fastest' : 'transfers'];
    if (main) {
      out.main = describeJourney(ctx, prof, origin, main, opts);
      if (other && (other.entry !== main.entry || other.stop !== main.stop)) {
        out.alt = describeJourney(ctx, prof, origin, other, opts);
        out.alt.why = Q.lim.sort === 'transfers' ? 'fastest' : 'transfers';
      }
      return out;
    }
    const c = closestOrigin(prof.R, stops, times, 0, stops.length, walkOnly, Q.lim);
    if (c) {
      out.closest = describeJourney(ctx, prof, origin, c, opts);
      out.reason = c.seconds > Q.lim.maxMinutes * 60 ? 'minutes' : 'transfers';
    } else out.reason = stops.length || Number.isFinite(walkOnly) ? 'no_route' : 'no_stops';
    return out;
  }

  publicQuery(Q) {
    return {
      date: Q.date, time: hhmm(Q.T), T: Q.T, maxMinutes: Q.lim.maxMinutes, maxTransfers: Q.lim.maxTransfers, sort: Q.lim.sort,
      buffer: Q.lim.buffer,
    };
  }

  // ---------------------------------------------------------------- search

  buildSearchIndex() {
    if (this.searchKeys) return;
    const n = this.B.aAdm.length;
    this.searchKeys = new Array(n);
    for (let i = 0; i < n; i++) this.searchKeys[i] = searchKey(this.addressLabel(i));
    const VJ = this.VJ; const V = this.V;
    this.groupKeys = VJ.groups.map((g, gi) => (V.groupDist[gi] >= 0 ? searchKey(g.name) : null));
  }

  /** Address and stop search; every query word has to start a word of the result (diacritics optional). */
  search(text, limit = 12) {
    this.buildSearchIndex();
    const tokens = normalizeText(text).split(' ').filter(Boolean);
    if (!tokens.length) return [];
    const B = this.B;
    const hits = [];
    const has = (key) => tokens.every((t) => key.includes(` ${t}`));
    for (let i = 0; i < this.searchKeys.length; i++) {
      const key = this.searchKeys[i];
      if (!has(key)) continue;
      const exactStart = key.startsWith(` ${tokens[0]}`) ? 0 : 1;
      hits.push({ i, score: exactStart, key });
    }
    hits.sort((a, b) => a.score - b.score
      || (B.aStreet[a.i] >= 0 ? this.BJ.streets[B.aStreet[a.i]] : this.BJ.parts[B.aPart[a.i]]).localeCompare(
        B.aStreet[b.i] >= 0 ? this.BJ.streets[B.aStreet[b.i]] : this.BJ.parts[B.aPart[b.i]], 'cs')
      || (B.aCo[a.i] || B.aCp[a.i]) - (B.aCo[b.i] || B.aCp[b.i]) || B.aCp[a.i] - B.aCp[b.i] || a.i - b.i);
    const out = [];
    const stops = [];
    this.groupKeys.forEach((key, gi) => { if (key && has(key)) stops.push(gi); });
    stops.sort((a, b) => this.VJ.groups[a].name.localeCompare(this.VJ.groups[b].name, 'cs') || a - b);
    for (const gi of stops.slice(0, 3)) {
      const g = this.VJ.groups[gi];
      out.push({ kind: 'stop', group: gi, label: g.name, sub: g.lines.slice(0, 8).join(', '), lat: this.V.groupLat[gi], lon: this.V.groupLon[gi] });
    }
    for (const h of hits.slice(0, Math.max(0, limit - out.length))) {
      const a = this.addressInfo(h.i);
      out.push({ kind: 'address', adm: a.adm, label: a.label, sub: [a.psc ? String(a.psc).replace(/^(\d{3})/, '$1 ') : null, a.district].filter(Boolean).join(' · '), lat: a.lat, lon: a.lon });
    }
    return out;
  }
}

export function publicOrigin(o) {
  if (!o) return null;
  const { kind, adm, label, lat, lon, district, part, psc, snapDistance, group, lines, picked, fromClick, sample } = o;
  return { kind, adm, label, lat, lon, district, part, psc, snapDistance, group, lines, picked, fromClick, sample };
}

let current = null;

/** Opens (or returns the already open) engine of the active version. */
export function openEngine(cfg, { reload = false } = {}) {
  const cur = findCurrent(cfg);
  if (!cur) return null;
  if (!reload && current && current.id === cur.version) return current;
  current = new Engine(cfg, cur.version);
  current.current = cur;
  return current;
}
