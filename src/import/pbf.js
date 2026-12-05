import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { log } from '../util/log.js';

function readVarint(buf, pos) {
  let v = 0; let mul = 1; let b;
  do { b = buf[pos.p++]; v += (b & 127) * mul; mul *= 128; } while (b >= 128);
  return v;
}

function parseBlobHeader(buf) {
  const pos = { p: 0 };
  let type = ''; let datasize = 0;
  while (pos.p < buf.length) {
    const key = readVarint(buf, pos); const f = Math.floor(key / 8); const w = key & 7;
    if (w === 2) {
      const len = readVarint(buf, pos);
      if (f === 1) type = buf.toString('utf8', pos.p, pos.p + len);
      pos.p += len;
    } else if (w === 0) {
      const v = readVarint(buf, pos);
      if (f === 3) datasize = v;
    } else throw new Error('Bad BlobHeader');
  }
  return { type, datasize };
}

/**
 * Reads an OSM PBF file in parallel. Returns nodes inside bbox (sorted by id), walkable ways and entrance nodes.
 */
export async function readPbf(file, { bbox, focus = null, threads = Math.max(1, Math.min(12, os.cpus().length - 1)) } = {}) {
  const fh = await fs.promises.open(file, 'r');
  const size = (await fh.stat()).size;
  const workers = [];
  const results = [];
  let inflight = 0;
  let waiter = null;
  let failure = null;
  const idle = [];
  const workerUrl = new URL('./pbf-worker.js', import.meta.url);
  for (let i = 0; i < threads; i++) {
    const w = new Worker(workerUrl, { workerData: { bbox, focus } });
    w.on('message', (res) => {
      inflight--;
      if (res.error) failure = new Error(res.error);
      else results[res.seq] = res;
      idle.push(w);
      if (waiter) { const f = waiter; waiter = null; f(); }
    });
    w.on('error', (e) => { failure = e; if (waiter) { const f = waiter; waiter = null; f(); } });
    workers.push(w);
    idle.push(w);
  }
  const wait = () => new Promise((resolve) => { waiter = resolve; });

  let pos = 0; let seq = 0; let lastLog = Date.now();
  const lenBuf = Buffer.alloc(4);
  try {
    while (pos < size) {
      if (failure) throw failure;
      await fh.read(lenBuf, 0, 4, pos);
      const hLen = lenBuf.readUInt32BE(0);
      pos += 4;
      const hBuf = Buffer.alloc(hLen);
      await fh.read(hBuf, 0, hLen, pos);
      pos += hLen;
      const { type, datasize } = parseBlobHeader(hBuf);
      if (type !== 'OSMData') { pos += datasize; continue; }
      const blob = new Uint8Array(datasize);
      await fh.read(blob, 0, datasize, pos);
      pos += datasize;
      while (idle.length === 0) { await wait(); if (failure) throw failure; }
      const w = idle.pop();
      inflight++;
      w.postMessage({ seq: seq++, blob }, [blob.buffer]);
      if (Date.now() - lastLog > 10000) { lastLog = Date.now(); log(`  PBF ${(100 * pos / size).toFixed(1)} %`); }
    }
    while (inflight > 0) { await wait(); if (failure) throw failure; }
  } finally {
    await fh.close();
    await Promise.all(workers.map((w) => w.terminate()));
  }

  // concatenate nodes in file order
  let nNodes = 0; let nWays = 0; let nRefs = 0; let nodesSeen = 0; let waysSeen = 0;
  for (const r of results) {
    if (!r) continue;
    nNodes += r.nodes.ids.length; nWays += r.ways.ids.length; nRefs += r.ways.refs.length;
    nodesSeen += r.nodesSeen; waysSeen += r.waysSeen;
  }
  const ids = new Float64Array(nNodes); const lat = new Int32Array(nNodes); const lon = new Int32Array(nNodes);
  const wIds = new Float64Array(nWays); const wCls = new Uint8Array(nWays); const wFlags = new Uint8Array(nWays);
  const wName = new Int32Array(nWays); const wRefStart = new Int32Array(nWays + 1); const wRefs = new Float64Array(nRefs);
  const names = []; const nameIndex = new Map();
  const entrances = [];
  let on = 0; let ow = 0; let or = 0;
  for (const r of results) {
    if (!r) continue;
    ids.set(r.nodes.ids, on); lat.set(r.nodes.lat, on); lon.set(r.nodes.lon, on); on += r.nodes.ids.length;
    const map = r.ways.names.map((n) => { let i = nameIndex.get(n); if (i === undefined) { i = names.length; names.push(n); nameIndex.set(n, i); } return i; });
    const k = r.ways.ids.length;
    wIds.set(r.ways.ids, ow); wCls.set(r.ways.cls, ow); wFlags.set(r.ways.flags, ow);
    for (let i = 0; i < k; i++) {
      wName[ow + i] = r.ways.name[i] >= 0 ? map[r.ways.name[i]] : -1;
      wRefStart[ow + i] = r.ways.refStart[i] + or;
    }
    wRefs.set(r.ways.refs, or);
    ow += k; or += r.ways.refs.length;
    for (const e of r.entrances) entrances.push(e);
  }
  wRefStart[nWays] = nRefs;
  // ensure sorted node ids
  let sorted = true;
  for (let i = 1; i < nNodes; i++) if (ids[i] <= ids[i - 1]) { sorted = false; break; }
  if (!sorted) {
    log('  PBF nodes not sorted – sorting');
    const perm = Array.from({ length: nNodes }, (_, i) => i).sort((a, b) => ids[a] - ids[b]);
    const i2 = new Float64Array(nNodes); const la2 = new Int32Array(nNodes); const lo2 = new Int32Array(nNodes);
    perm.forEach((p, i) => { i2[i] = ids[p]; la2[i] = lat[p]; lo2[i] = lon[p]; });
    ids.set(i2); lat.set(la2); lon.set(lo2);
  }
  log(`PBF: ${nodesSeen} nodes read, ${nNodes} inside clip box; ${waysSeen} ways read, ${nWays} walkable; ${entrances.length} entrance nodes`);
  return {
    nodes: { ids, lat, lon },
    ways: { ids: wIds, cls: wCls, flags: wFlags, name: wName, refStart: wRefStart, refs: wRefs, names },
    entrances,
  };
}

export function findNode(ids, id) {
  let lo = 0; let hi = ids.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = ids[mid];
    if (v < id) lo = mid + 1; else if (v > id) hi = mid - 1; else return mid;
  }
  return -1;
}
