// Worker: decodes one OSM PBF data blob and returns walkable ways, nodes inside the clip box and entrance nodes.
import { parentPort, workerData } from 'node:worker_threads';
import zlib from 'node:zlib';
import { HW_CLASS_INDEX, CLS, FLAG, MOTOR_CLASSES } from './osm-tags.js';

const [minLon, minLat, maxLon, maxLat] = workerData.bbox;
const MINLAT = Math.round(minLat * 1e7);
const MAXLAT = Math.round(maxLat * 1e7);
const MINLON = Math.round(minLon * 1e7);
const MAXLON = Math.round(maxLon * 1e7);
const focus = workerData.focus; // { lat, lon, radius } – keep generic entrances only near the destination

let P = 0;

function rv(b) {
  let x = b[P++];
  if (x < 128) return x;
  x &= 127;
  let c = b[P++]; x |= (c & 127) << 7; if (c < 128) return x;
  c = b[P++]; x |= (c & 127) << 14; if (c < 128) return x;
  c = b[P++]; x |= (c & 127) << 21; if (c < 128) return x;
  let v = x;
  let mul = 268435456;
  do { c = b[P++]; v += (c & 127) * mul; mul *= 128; } while (c >= 128);
  return v;
}

function zz(n) {
  if (n <= 0x7fffffff) return (n >>> 1) ^ -(n & 1);
  return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
}

function int64(n) {
  return n >= 9223372036854775807 ? n - 18446744073709551616 : n;
}

function skip(b, w) {
  if (w === 0) rv(b);
  else if (w === 1) P += 8;
  else if (w === 2) { const len = rv(b); P += len; }
  else if (w === 5) P += 4;
  else throw new Error(`Unsupported wire type ${w}`);
}

function unpackBlob(b) {
  P = 0;
  let raw = null; let zdata = null;
  while (P < b.length) {
    const key = rv(b); const f = key >>> 3; const w = key & 7;
    if (w === 2 && (f === 1 || f === 3)) {
      const len = rv(b);
      const sub = b.subarray(P, P + len);
      P += len;
      if (f === 1) raw = sub; else zdata = sub;
    } else if (w === 2 && f >= 4) {
      throw new Error('Unsupported PBF compression (only zlib/raw)');
    } else skip(b, w);
  }
  if (raw) return raw;
  if (zdata) return zlib.inflateSync(zdata);
  throw new Error('Empty blob');
}

class G {
  constructor(T, n = 1024) { this.T = T; this.a = new T(n); this.n = 0; }
  push(v) { if (this.n === this.a.length) { const x = new this.T(this.a.length * 2); x.set(this.a); this.a = x; } this.a[this.n++] = v; }
  out() { return this.a.slice(0, this.n); }
}

const KEYS = ['highway', 'railway', 'public_transport', 'man_made', 'foot', 'access', 'motorroad', 'tunnel', 'bridge',
  'indoor', 'area', 'name', 'sidewalk', 'entrance', 'ref', 'addr:street', 'addr:housenumber', 'addr:streetnumber',
  'addr:conscriptionnumber', 'level', 'covered', 'footway', 'sidewalk:both', 'sidewalk:left', 'sidewalk:right'];
const K = Object.fromEntries(KEYS.map((k, i) => [k.replace(/[^a-z]/g, '_'), i]));

function decodeBlock(b) {
  P = 0;
  const end = b.length;
  let strings = [];
  const groups = [];
  let gran = 100; let latOff = 0; let lonOff = 0;
  while (P < end) {
    const key = rv(b); const f = key >>> 3; const w = key & 7;
    if (f === 1 && w === 2) {
      const len = rv(b); const e = P + len;
      while (P < e) {
        const k2 = rv(b);
        if ((k2 >>> 3) === 1 && (k2 & 7) === 2) { const l = rv(b); strings.push(b.toString('utf8', P, P + l)); P += l; } else skip(b, k2 & 7);
      }
    } else if (f === 2 && w === 2) {
      const len = rv(b); groups.push([P, P + len]); P += len;
    } else if (f === 17 && w === 0) gran = rv(b);
    else if (f === 19 && w === 0) latOff = int64(rv(b));
    else if (f === 20 && w === 0) lonOff = int64(rv(b));
    else skip(b, w);
  }
  const keyCode = new Int8Array(strings.length).fill(-1);
  const keyIndex = new Map(KEYS.map((k, i) => [k, i]));
  strings.forEach((s, i) => { const c = keyIndex.get(s); if (c !== undefined) keyCode[i] = c; });

  const nIds = new G(Float64Array, 8192); const nLat = new G(Int32Array, 8192); const nLon = new G(Int32Array, 8192);
  const entrances = [];
  const wIds = new G(Float64Array, 256); const wCls = new G(Uint8Array, 256); const wFlags = new G(Uint8Array, 256);
  const wName = new G(Int32Array, 256); const wRefStart = new G(Int32Array, 256); const wRefs = new G(Float64Array, 4096);
  const names = []; const nameIdx = new Map();
  let waysSeen = 0; let nodesSeen = 0;

  const tagVals = new Array(KEYS.length);

  const considerNode = (id, la, lo, tagPairs) => {
    // tagPairs: array of [keyStringIndex, valStringIndex]
    let entrance = null; let railway = null;
    for (const [ki, vi] of tagPairs) {
      const c = keyCode[ki];
      if (c === K.entrance) entrance = strings[vi];
      else if (c === K.railway) railway = strings[vi];
    }
    const isSubway = railway === 'subway_entrance' || entrance === 'subway_entrance';
    if (!entrance && !isSubway) return;
    if (!isSubway && focus) {
      const dLat = (la / 1e7 - focus.lat) * 111195;
      const dLon = (lo / 1e7 - focus.lon) * 111195 * Math.cos(focus.lat * Math.PI / 180);
      if (dLat * dLat + dLon * dLon > focus.radius * focus.radius) return;
    }
    const tags = {};
    for (const [ki, vi] of tagPairs) tags[strings[ki]] = strings[vi];
    entrances.push({ id, lat: la / 1e7, lon: lo / 1e7, subway: isSubway, tags });
  };

  for (const [gs, ge] of groups) {
    P = gs;
    while (P < ge) {
      const key = rv(b); const f = key >>> 3; const w = key & 7;
      if (f === 2 && w === 2) {
        // DenseNodes
        const len = rv(b); const de = P + len;
        let idS = 0; let idE = 0; let laS = 0; let laE = 0; let loS = 0; let loE = 0; let kvS = 0; let kvE = 0;
        while (P < de) {
          const k2 = rv(b); const f2 = k2 >>> 3; const w2 = k2 & 7;
          if (w2 === 2) {
            const l = rv(b); const s = P; P += l;
            if (f2 === 1) { idS = s; idE = P; } else if (f2 === 8) { laS = s; laE = P; } else if (f2 === 9) { loS = s; loE = P; } else if (f2 === 10) { kvS = s; kvE = P; }
          } else skip(b, w2);
        }
        let pi = idS; let pla = laS; let plo = loS; let pkv = kvS;
        let id = 0; let lat = 0; let lon = 0;
        while (pi < idE) {
          P = pi; id += zz(rv(b)); pi = P;
          P = pla; lat += zz(rv(b)); pla = P;
          P = plo; lon += zz(rv(b)); plo = P;
          nodesSeen++;
          let tagFrom = -1; let tagTo = -1;
          if (pkv < kvE) {
            P = pkv; tagFrom = P;
            while (true) { const k = rv(b); if (k === 0) break; rv(b); }
            tagTo = P - 1; pkv = P;
          }
          const la = Math.round((latOff + gran * lat) / 100);
          const lo = Math.round((lonOff + gran * lon) / 100);
          if (la < MINLAT || la > MAXLAT || lo < MINLON || lo > MAXLON) continue;
          nIds.push(id); nLat.push(la); nLon.push(lo);
          if (tagFrom >= 0 && tagTo > tagFrom) {
            const save = P;
            P = tagFrom;
            const pairs = [];
            let interesting = false;
            while (P < tagTo) { const k = rv(b); const v = rv(b); pairs.push([k, v]); const c = keyCode[k]; if (c === K.entrance || c === K.railway) interesting = true; }
            if (interesting) considerNode(id, la, lo, pairs);
            P = save;
          }
        }
        P = de;
      } else if (f === 1 && w === 2) {
        // plain Node
        const len = rv(b); const ne = P + len;
        let id = 0; let lat = 0; let lon = 0; let kS = 0; let kE = 0; let vS = 0; let vE = 0;
        while (P < ne) {
          const k2 = rv(b); const f2 = k2 >>> 3; const w2 = k2 & 7;
          if (f2 === 1 && w2 === 0) id = zz(rv(b));
          else if (f2 === 8 && w2 === 0) lat = zz(rv(b));
          else if (f2 === 9 && w2 === 0) lon = zz(rv(b));
          else if (f2 === 2 && w2 === 2) { const l = rv(b); kS = P; P += l; kE = P; }
          else if (f2 === 3 && w2 === 2) { const l = rv(b); vS = P; P += l; vE = P; }
          else skip(b, w2);
        }
        nodesSeen++;
        const la = Math.round((latOff + gran * lat) / 100);
        const lo = Math.round((lonOff + gran * lon) / 100);
        if (la >= MINLAT && la <= MAXLAT && lo >= MINLON && lo <= MAXLON) {
          nIds.push(id); nLat.push(la); nLon.push(lo);
          if (kE > kS) {
            const pairs = []; let pk = kS; let pv = vS;
            while (pk < kE && pv < vE) { P = pk; const k = rv(b); pk = P; P = pv; const v = rv(b); pv = P; pairs.push([k, v]); }
            considerNode(id, la, lo, pairs);
          }
        }
        P = ne;
      } else if (f === 3 && w === 2) {
        // Way
        const len = rv(b); const we = P + len;
        let id = 0; let kS = 0; let kE = 0; let vS = 0; let vE = 0; let rS = 0; let rE = 0;
        while (P < we) {
          const k2 = rv(b); const f2 = k2 >>> 3; const w2 = k2 & 7;
          if (f2 === 1 && w2 === 0) id = rv(b);
          else if (w2 === 2) {
            const l = rv(b); const s = P; P += l;
            if (f2 === 2) { kS = s; kE = P; } else if (f2 === 3) { vS = s; vE = P; } else if (f2 === 8) { rS = s; rE = P; }
          } else skip(b, w2);
        }
        waysSeen++;
        tagVals.fill(undefined);
        let pk = kS; let pv = vS; let any = false;
        while (pk < kE && pv < vE) {
          P = pk; const k = rv(b); pk = P; P = pv; const v = rv(b); pv = P;
          const c = keyCode[k];
          if (c >= 0) { tagVals[c] = strings[v]; any = true; }
        }
        P = we;
        if (!any) continue;
        const res = classify(tagVals);
        if (!res) continue;
        // refs
        wIds.push(id); wCls.push(res.cls); wFlags.push(res.flags);
        const nm = tagVals[K.name] || '';
        let ni = -1;
        if (nm) { ni = nameIdx.get(nm); if (ni === undefined) { ni = names.length; names.push(nm); nameIdx.set(nm, ni); } }
        wName.push(ni);
        wRefStart.push(wRefs.n);
        P = rS; let ref = 0;
        while (P < rE) { ref += zz(rv(b)); wRefs.push(ref); }
        P = we;
      } else skip(b, w);
    }
  }
  return {
    nodes: { ids: nIds.out(), lat: nLat.out(), lon: nLon.out() },
    entrances,
    ways: { ids: wIds.out(), cls: wCls.out(), flags: wFlags.out(), name: wName.out(), refStart: wRefStart.out(), refs: wRefs.out(), names },
    nodesSeen, waysSeen,
  };
}

const FOOT_OK = new Set(['yes', 'designated', 'permissive']);
const SIDEWALK_YES = new Set(['both', 'left', 'right', 'yes']);

function classify(t) {
  let cls = -1;
  const hw = t[K.highway];
  if (hw !== undefined) {
    cls = HW_CLASS_INDEX.get(hw) ?? -1;
    if (cls < 0 && hw === 'platform') cls = CLS.platform;
  }
  if (cls < 0) {
    if (t[K.railway] === 'platform') cls = CLS.railway_platform;
    else if (t[K.public_transport] === 'platform') cls = CLS.pt_platform;
    else if (t[K.man_made] === 'pier') cls = CLS.pier;
  }
  if (cls < 0) return null;
  const foot = t[K.foot];
  if (foot === 'no' || foot === 'private' || foot === 'use_sidepath' || foot === 'discouraged') return null;
  const access = t[K.access];
  if ((access === 'no' || access === 'private') && !FOOT_OK.has(foot)) return null;
  if (t[K.motorroad] === 'yes') return null;
  const tunnel = t[K.tunnel];
  const isTunnel = tunnel === 'yes' || tunnel === 'building_passage' || tunnel === 'covered';
  if (tunnel === 'yes' && MOTOR_CLASSES.has(cls) && !FOOT_OK.has(foot)) {
    const sw = t[K.sidewalk];
    if (!SIDEWALK_YES.has(sw) && !SIDEWALK_YES.has(t[K.sidewalk_both]) && !t[K.sidewalk_left] && !t[K.sidewalk_right]) return null;
  }
  let flags = 0;
  if (isTunnel && tunnel !== 'building_passage') flags |= FLAG.TUNNEL;
  const bridge = t[K.bridge];
  if (bridge && bridge !== 'no') flags |= FLAG.BRIDGE;
  if (cls === CLS.steps) flags |= FLAG.STEPS;
  if (cls === CLS.platform || cls === CLS.railway_platform || cls === CLS.pt_platform) flags |= FLAG.PLATFORM;
  const indoor = t[K.indoor];
  if ((indoor && indoor !== 'no') || cls === CLS.corridor) flags |= FLAG.INDOOR;
  if (t[K.area] === 'yes' || ((cls === CLS.railway_platform || cls === CLS.pt_platform || cls === CLS.platform) && t[K.area] !== 'no')) flags |= FLAG.AREA;
  return { cls, flags };
}

parentPort.on('message', (msg) => {
  try {
    const raw = unpackBlob(Buffer.from(msg.blob.buffer, msg.blob.byteOffset, msg.blob.byteLength));
    const res = decodeBlock(raw);
    res.seq = msg.seq;
    const transfer = [res.nodes.ids.buffer, res.nodes.lat.buffer, res.nodes.lon.buffer,
      res.ways.ids.buffer, res.ways.cls.buffer, res.ways.flags.buffer, res.ways.name.buffer, res.ways.refStart.buffer, res.ways.refs.buffer];
    parentPort.postMessage(res, transfer);
  } catch (e) {
    parentPort.postMessage({ seq: msg.seq, error: e.stack || String(e) });
  }
});
