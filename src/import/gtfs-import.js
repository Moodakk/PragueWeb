import { openZip } from '../util/zip.js';
import { readCsv } from '../util/csv.js';
import { Grow, saveBin } from '../util/binio.js';
import { addDays, daysBetween } from '../util/time.js';
import { haversine, simplifyLatLon } from '../util/geo.js';
import { log, timer } from '../util/log.js';

export const PICKUP = 1;
export const DROPOFF = 2;

function parseGtfsTime(s) {
  if (!s) return NaN;
  const a = s.indexOf(':');
  const b = s.indexOf(':', a + 1);
  const h = +s.slice(0, a);
  const m = +s.slice(a + 1, b === -1 ? undefined : b);
  const sec = b === -1 ? 0 : +s.slice(b + 1);
  return h * 3600 + m * 60 + sec;
}

const col = (h, name) => (h.has(name) ? h.get(name) : -1);
const val = (r, i) => (i >= 0 ? r[i] ?? '' : '');

/**
 * Imports a PID GTFS zip into a compact binary file.
 * Physical stops = GTFS stop records (location_type 0) merged by ASW node+stop id
 * (PID publishes one platform several times with different tariff zones).
 */
export async function importGtfs(zipPath, outFile, { shapeTolerance = 4 } = {}) {
  const done = timer('GTFS import');
  const zip = await openZip(zipPath);
  const read = async (name, onRow) => {
    if (!zip.has(name)) return false;
    await readCsv(await zip.stream(name), {}, onRow);
    return true;
  };

  // feed info / agency
  let feedInfo = {};
  await read('feed_info.txt', (r, h) => {
    feedInfo = {
      publisher: val(r, col(h, 'feed_publisher_name')),
      url: val(r, col(h, 'feed_publisher_url')),
      start: +val(r, col(h, 'feed_start_date')) || null,
      end: +val(r, col(h, 'feed_end_date')) || null,
      version: val(r, col(h, 'feed_version')) || null,
    };
  });
  const agencies = [];
  await read('agency.txt', (r, h) => agencies.push({ id: val(r, col(h, 'agency_id')), name: val(r, col(h, 'agency_name')), url: val(r, col(h, 'agency_url')) }));

  // stops
  const stopIds = []; const stopNames = []; const platformCodes = [];
  const sLat = new Grow(Float64Array); const sLon = new Grow(Float64Array);
  const sType = new Grow(Uint8Array); const sNode = new Grow(Int32Array); const sAsw = new Grow(Int32Array);
  const sZone = new Grow(Int8Array); const sWheel = new Grow(Uint8Array);
  const parentRaw = []; const levelRaw = [];
  const stopIndex = new Map();
  await read('stops.txt', (r, h) => {
    const id = val(r, col(h, 'stop_id'));
    stopIndex.set(id, stopIds.length);
    stopIds.push(id);
    stopNames.push(val(r, col(h, 'stop_name')));
    platformCodes.push(val(r, col(h, 'platform_code')));
    sLat.push(+val(r, col(h, 'stop_lat')));
    sLon.push(+val(r, col(h, 'stop_lon')));
    sType.push(+val(r, col(h, 'location_type')) || 0);
    sNode.push(+val(r, col(h, 'asw_node_id')) || 0);
    sAsw.push(+val(r, col(h, 'asw_stop_id')) || 0);
    const zr = val(r, col(h, 'zone_region_type'));
    sZone.push(zr === '' ? -1 : +zr);
    sWheel.push(+val(r, col(h, 'wheelchair_boarding')) || 0);
    parentRaw.push(val(r, col(h, 'parent_station')));
    levelRaw.push(val(r, col(h, 'level_id')));
  });
  const nStops = stopIds.length;
  const stopParent = new Int32Array(nStops).fill(-1);
  parentRaw.forEach((p, i) => { if (p && stopIndex.has(p)) stopParent[i] = stopIndex.get(p); });
  const levels = new Map();
  await read('levels.txt', (r, h) => levels.set(val(r, col(h, 'level_id')), { index: +val(r, col(h, 'level_index')), name: val(r, col(h, 'level_name')) }));
  const stopLevel = new Float32Array(nStops).fill(NaN);
  levelRaw.forEach((l, i) => { if (l && levels.has(l)) stopLevel[i] = levels.get(l).index; });

  // physical stops
  const stopLatA = sLat.toArray(); const stopLonA = sLon.toArray();
  const stopTypeA = sType.toArray(); const stopNodeA = sNode.toArray(); const stopAswA = sAsw.toArray();
  const stopPhys = new Int32Array(nStops).fill(-1);
  const physKey = new Map();
  const physRecords = [];
  for (let i = 0; i < nStops; i++) {
    if (stopTypeA[i] !== 0) continue;
    let key = stopNodeA[i] && stopAswA[i] ? `${stopNodeA[i]}:${stopAswA[i]}` : `id:${stopIds[i]}`;
    let p = physKey.get(key);
    if (p !== undefined) {
      const r0 = physRecords[p][0];
      if (haversine(stopLatA[i], stopLonA[i], stopLatA[r0], stopLonA[r0]) > 30) {
        key = `id:${stopIds[i]}`;
        p = undefined;
      }
    }
    if (p === undefined) {
      p = physRecords.length;
      physKey.set(key, p);
      physRecords.push([]);
    }
    physRecords[p].push(i);
    stopPhys[i] = p;
  }
  const nPhys = physRecords.length;
  const physLat = new Float64Array(nPhys); const physLon = new Float64Array(nPhys);
  const physNode = new Int32Array(nPhys); const physFirstStop = new Int32Array(nPhys);
  const physZone = new Int8Array(nPhys).fill(-1);
  physRecords.forEach((recs, p) => {
    let la = 0; let lo = 0;
    for (const i of recs) { la += stopLatA[i]; lo += stopLonA[i]; }
    physLat[p] = la / recs.length; physLon[p] = lo / recs.length;
    physNode[p] = stopNodeA[recs[0]];
    // prefer the Prague (…P) record as representative
    const pr = recs.find((i) => sZone.arr[i] === 1) ?? recs[0];
    physFirstStop[p] = pr;
    physZone[p] = Math.max(...recs.map((i) => sZone.arr[i]));
  });
  log(`stops: ${nStops} records, ${nPhys} physical boarding points`);

  // routes
  const routes = []; const routeIndex = new Map();
  await read('routes.txt', (r, h) => {
    routeIndex.set(val(r, col(h, 'route_id')), routes.length);
    routes.push({
      id: val(r, col(h, 'route_id')),
      short: val(r, col(h, 'route_short_name')),
      long: val(r, col(h, 'route_long_name')),
      type: +val(r, col(h, 'route_type')),
      color: val(r, col(h, 'route_color')) || null,
      textColor: val(r, col(h, 'route_text_color')) || null,
      night: val(r, col(h, 'is_night')) === '1',
      regional: val(r, col(h, 'is_regional')) === '1',
      substitute: val(r, col(h, 'is_substitute_transport')) === '1',
    });
  });

  // calendar
  const services = new Map();
  const getService = (id) => {
    let s = services.get(id);
    if (!s) { s = { idx: services.size, id, days: null, start: 0, end: 0, add: [], remove: [] }; services.set(id, s); }
    return s;
  };
  let minDate = Infinity; let maxDate = -Infinity;
  await read('calendar.txt', (r, h) => {
    const s = getService(val(r, col(h, 'service_id')));
    s.days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => val(r, col(h, d)) === '1');
    s.start = +val(r, col(h, 'start_date')); s.end = +val(r, col(h, 'end_date'));
    minDate = Math.min(minDate, s.start); maxDate = Math.max(maxDate, s.end);
  });
  await read('calendar_dates.txt', (r, h) => {
    const s = getService(val(r, col(h, 'service_id')));
    const d = +val(r, col(h, 'date'));
    (val(r, col(h, 'exception_type')) === '1' ? s.add : s.remove).push(d);
    minDate = Math.min(minDate, d); maxDate = Math.max(maxDate, d);
  });
  const nDays = daysBetween(minDate, maxDate) + 1;
  const serviceDays = new Uint8Array(services.size * nDays);
  for (const s of services.values()) {
    if (s.days) {
      for (let d = s.start; d <= s.end; d = addDays(d, 1)) {
        const wd = (new Date(Date.UTC(Math.floor(d / 10000), Math.floor(d / 100) % 100 - 1, d % 100)).getUTCDay() + 6) % 7;
        if (s.days[wd]) serviceDays[s.idx * nDays + daysBetween(minDate, d)] = 1;
      }
    }
    for (const d of s.add) serviceDays[s.idx * nDays + daysBetween(minDate, d)] = 1;
    for (const d of s.remove) serviceDays[s.idx * nDays + daysBetween(minDate, d)] = 0;
  }
  const serviceIds = [...services.keys()];
  log(`services: ${services.size}, calendar ${minDate}–${maxDate}`);

  // shapes (simplified), read before trips so we can map shape ids
  const shapeIndex = new Map();
  const shapeStart = new Grow(Int32Array); const shapeLat = new Grow(Float32Array);
  const shapeLon = new Grow(Float32Array); const shapeDist = new Grow(Float32Array);
  {
    let cur = null; let pts = [];
    const flush = () => {
      if (cur === null) return;
      pts.sort((a, b) => a[3] - b[3]);
      const simp = simplifyLatLon(pts, shapeTolerance);
      shapeIndex.set(cur, shapeIndex.size);
      shapeStart.push(shapeLat.length);
      for (const p of simp) { shapeLat.push(p[0]); shapeLon.push(p[1]); shapeDist.push(p[2]); }
      pts = [];
    };
    await read('shapes.txt', (r, h) => {
      const id = r[col(h, 'shape_id')];
      if (id !== cur) { flush(); cur = id; }
      pts.push([+r[col(h, 'shape_pt_lat')], +r[col(h, 'shape_pt_lon')], +r[col(h, 'shape_dist_traveled')] || 0, +r[col(h, 'shape_pt_sequence')]]);
    });
    flush();
    shapeStart.push(shapeLat.length);
  }
  log(`shapes: ${shapeIndex.size}, ${shapeLat.length} simplified points`);

  // trips
  const tripIds = []; const tripIndex = new Map();
  const tRoute = new Grow(Int32Array); const tService = new Grow(Int32Array); const tBlock = new Grow(Int32Array);
  const tShape = new Grow(Int32Array); const tHead = new Grow(Int32Array); const tDir = new Grow(Int8Array);
  const tExc = new Grow(Uint8Array);
  const headsigns = []; const headIndex = new Map();
  const blockIndex = new Map();
  await read('trips.txt', (r, h) => {
    const id = val(r, col(h, 'trip_id'));
    tripIndex.set(id, tripIds.length);
    tripIds.push(id);
    tRoute.push(routeIndex.get(val(r, col(h, 'route_id'))) ?? -1);
    tService.push(services.get(val(r, col(h, 'service_id')))?.idx ?? -1);
    const b = val(r, col(h, 'block_id'));
    if (b) { if (!blockIndex.has(b)) blockIndex.set(b, blockIndex.size); tBlock.push(blockIndex.get(b)); } else tBlock.push(-1);
    tShape.push(shapeIndex.get(val(r, col(h, 'shape_id'))) ?? -1);
    const hs = val(r, col(h, 'trip_headsign'));
    if (!headIndex.has(hs)) { headIndex.set(hs, headsigns.length); headsigns.push(hs); }
    tHead.push(headIndex.get(hs));
    tDir.push(+val(r, col(h, 'direction_id')) || 0);
    tExc.push(+val(r, col(h, 'exceptional')) || 0);
  });
  const nTrips = tripIds.length;

  // stop_times -> per trip templates (physical stops + flags) and times
  const tTplStart = new Int32Array(nTrips).fill(-1); const tNStops = new Int32Array(nTrips);
  const tTimeStart = new Int32Array(nTrips).fill(-1);
  const times = new Grow(Int32Array, 1 << 22); const dists = new Grow(Float32Array, 1 << 21);
  const tplStops = new Grow(Int32Array, 1 << 20); const tplFlags = new Grow(Uint8Array, 1 << 20);
  const tplIndex = new Map();
  let dropped = 0;
  {
    let curTrip = -1; let buf = [];
    const flush = () => {
      if (curTrip < 0) return;
      // drop pass-through rows (no boarding, no alighting)
      const rows = buf.filter((x) => (x.flags & 3) !== 0);
      dropped += buf.length - rows.length;
      buf = [];
      if (rows.length < 2) return;
      // fill missing times by linear interpolation on sequence index
      for (let i = 0; i < rows.length; i++) {
        if (Number.isNaN(rows[i].arr)) rows[i].arr = rows[i].dep;
        if (Number.isNaN(rows[i].dep)) rows[i].dep = rows[i].arr;
      }
      for (let i = 0; i < rows.length; i++) {
        if (!Number.isNaN(rows[i].arr)) continue;
        let a = i - 1; let b = i + 1;
        while (b < rows.length && Number.isNaN(rows[b].arr)) b++;
        const ta = rows[a].dep; const tb = rows[b].arr;
        for (let k = i; k < b; k++) { rows[k].arr = rows[k].dep = Math.round(ta + ((tb - ta) * (k - a)) / (b - a)); }
      }
      const key = rows.map((x) => x.stop + '.' + x.flags).join(',');
      let tpl = tplIndex.get(key);
      if (tpl === undefined) {
        tpl = tplStops.length;
        tplIndex.set(key, tpl);
        for (const x of rows) { tplStops.push(x.stop); tplFlags.push(x.flags); }
      }
      tTplStart[curTrip] = tpl;
      tNStops[curTrip] = rows.length;
      tTimeStart[curTrip] = times.length;
      for (const x of rows) { times.push(x.arr); times.push(x.dep); dists.push(x.dist); }
    };
    let ci = null;
    await read('stop_times.txt', (r, h) => {
      if (!ci) {
        ci = {
          trip: col(h, 'trip_id'), arr: col(h, 'arrival_time'), dep: col(h, 'departure_time'), stop: col(h, 'stop_id'),
          pu: col(h, 'pickup_type'), dof: col(h, 'drop_off_type'), dist: col(h, 'shape_dist_traveled'),
        };
      }
      const t = tripIndex.get(r[ci.trip]);
      if (t !== curTrip) { flush(); curTrip = t ?? -1; }
      if (curTrip < 0) return;
      const s = stopIndex.get(r[ci.stop]);
      if (s === undefined || stopPhys[s] < 0) return;
      const pu = +(r[ci.pu] || 0); const dof = +(r[ci.dof] || 0);
      buf.push({
        stop: stopPhys[s],
        flags: (pu !== 1 ? PICKUP : 0) | (dof !== 1 ? DROPOFF : 0),
        arr: parseGtfsTime(r[ci.arr]),
        dep: parseGtfsTime(r[ci.dep]),
        dist: ci.dist >= 0 ? +r[ci.dist] || 0 : 0,
      });
    });
    flush();
  }
  log(`trips: ${nTrips}, stop events: ${times.length / 2}, templates: ${tplIndex.size}, pass-through rows dropped: ${dropped}`);

  // transfers (type 2 = minimum transfer time between stops)
  const xFrom = new Grow(Int32Array); const xTo = new Grow(Int32Array); const xTime = new Grow(Int32Array);
  await read('transfers.txt', (r, h) => {
    if (val(r, col(h, 'transfer_type')) !== '2') return;
    if (val(r, col(h, 'from_trip_id')) || val(r, col(h, 'to_trip_id'))) return;
    const a = stopIndex.get(val(r, col(h, 'from_stop_id'))); const b = stopIndex.get(val(r, col(h, 'to_stop_id')));
    if (a === undefined || b === undefined || stopPhys[a] < 0 || stopPhys[b] < 0) return;
    xFrom.push(stopPhys[a]); xTo.push(stopPhys[b]); xTime.push(+val(r, col(h, 'min_transfer_time')) || 0);
  });

  // pathways
  const pFrom = new Grow(Int32Array); const pTo = new Grow(Int32Array); const pMode = new Grow(Uint8Array);
  const pBidir = new Grow(Uint8Array); const pTime = new Grow(Float32Array); const pStairs = new Grow(Int32Array);
  await read('pathways.txt', (r, h) => {
    const a = stopIndex.get(val(r, col(h, 'from_stop_id'))); const b = stopIndex.get(val(r, col(h, 'to_stop_id')));
    if (a === undefined || b === undefined) return;
    pFrom.push(a); pTo.push(b);
    pMode.push(+val(r, col(h, 'pathway_mode')) || 1);
    pBidir.push(val(r, col(h, 'is_bidirectional')) === '1' ? 1 : 0);
    const tt = val(r, col(h, 'traversal_time'));
    pTime.push(tt === '' ? NaN : +tt);
    pStairs.push(+val(r, col(h, 'stair_count')) || 0);
  });
  zip.close();

  const meta = {
    feedInfo, agencies, routes, serviceIds, serviceBaseDate: minDate, serviceNumDays: nDays,
    stopIds, stopNames, platformCodes, headsigns, tripIds,
    counts: {
      stopRecords: nStops, physicalStops: nPhys, routes: routes.length, trips: nTrips, stopEvents: times.length / 2,
      templates: tplIndex.size, shapes: shapeIndex.size, pathways: pFrom.length, minTransfers: xFrom.length,
      blocks: blockIndex.size,
    },
  };
  saveBin(outFile, {
    stopLat: stopLatA, stopLon: stopLonA, stopType: stopTypeA, stopParent, stopLevel, stopNode: stopNodeA, stopAsw: stopAswA,
    stopZone: sZone.toArray(), stopWheel: sWheel.toArray(), stopPhys,
    physLat, physLon, physNode, physFirstStop, physZone,
    tripRoute: tRoute.toArray(), tripService: tService.toArray(), tripBlock: tBlock.toArray(), tripShape: tShape.toArray(),
    tripHead: tHead.toArray(), tripDir: tDir.toArray(), tripExceptional: tExc.toArray(),
    tripTplStart: tTplStart, tripNStops: tNStops, tripTimeStart: tTimeStart,
    times: times.toArray(), dists: dists.toArray(), tplStops: tplStops.toArray(), tplFlags: tplFlags.toArray(),
    serviceDays,
    xferFrom: xFrom.toArray(), xferTo: xTo.toArray(), xferTime: xTime.toArray(),
    pathFrom: pFrom.toArray(), pathTo: pTo.toArray(), pathMode: pMode.toArray(), pathBidir: pBidir.toArray(),
    pathTime: pTime.toArray(), pathStairs: pStairs.toArray(),
    shapeStart: shapeStart.toArray(), shapeLat: shapeLat.toArray(), shapeLon: shapeLon.toArray(), shapeDist: shapeDist.toArray(),
  }, meta);
  done();
  return meta;
}
