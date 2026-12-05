import { PICKUP, DROPOFF } from '../import/gtfs-import.js';

const NONE = -2147483648;
const ENTRY_MUL = 2 ** 24; // stop index sort key = cost · 2^24 + entry: exact while entries < 2^24 and cost < 2^29 s

class Table {
  constructor(fields, cap = 1 << 16) {
    this.n = 0;
    this.cap = cap;
    this.fields = fields;
    for (const [name, Type] of Object.entries(fields)) this[name] = new Type(cap);
  }

  alloc() {
    if (this.n === this.cap) {
      this.cap *= 2;
      for (const name of Object.keys(this.fields)) {
        const x = new this.fields[name](this.cap);
        x.set(this[name]);
        this[name] = x;
      }
    }
    return this.n++;
  }

  trim() {
    for (const name of Object.keys(this.fields)) this[name] = this[name].slice(0, this.n);
    this.cap = this.n;
  }
}

/**
 * Reverse range-RAPTOR towards the clinic.
 *
 * Arrival times α at the clinic inside [lo, T] are processed in ascending order; labels persist between them.
 * B labels: latest boarding time at a stop reaching the clinic with ≤ k vehicles; A labels: latest alighting time at a stop.
 * Every improvement is stored as an entry, so the entries of one stop form its profile (later boarding ⇒ later arrival).
 *
 * B entry: boarding at `bStop` at `bTime` on virtual trip `bTrip` (pattern positions bBoard → bAlight), the chain
 * reaches the clinic at `bAlpha` with `bVeh` vehicles and `bWalk` seconds of walking after this boarding.
 * A entry: arrival at `aStop` by `aTime` is enough; `aParent` = next boarding (B entry) or −1 = walk to the clinic.
 */
export function runRaptor(tt, V, { T, lo, maxVehicles = 3, maxRideSeconds = 90 * 60 - 120 }) {
  const nPhys = tt.spStart.length - 1;
  const K = maxVehicles;
  const maxRide = maxRideSeconds;
  const { patStopStart, patStops, patFlags, patNTrips, patTimeOff, patTripStart, arr, dep, spStart, spPat, spPos } = tt;
  const { fpStart, fpFrom, fpTau, fpWalk } = V;
  const nPat = tt.nPatterns;

  // arrival events at the clinic: (α, egress stop)
  const evKeys = [];
  for (let i = 0; i < V.egressStop.length; i++) {
    const q = V.egressStop[i]; const eq = V.egressTime[i];
    for (let s = spStart[q]; s < spStart[q + 1]; s++) {
      const P = spPat[s]; const pos = spPos[s];
      if (pos === 0 || !(patFlags[patStopStart[P] + pos] & DROPOFF)) continue;
      const nTr = patNTrips[P]; const col = patTimeOff[P] + pos * nTr;
      for (let j = 0; j < nTr; j++) {
        const a = arr[col + j] + eq;
        if (a >= lo && a <= T) evKeys.push(a * nPhys + q);
      }
    }
  }
  const ev = Float64Array.from(evKeys).sort();
  const egressOf = new Float64Array(nPhys).fill(Infinity);
  for (let i = 0; i < V.egressStop.length; i++) egressOf[V.egressStop[i]] = V.egressTime[i];

  const Bt = new Table({
    bStop: Int32Array, bVeh: Uint8Array, bTime: Int32Array, bAlpha: Int32Array, bWalk: Int32Array,
    bTrip: Int32Array, bBoard: Int16Array, bAlight: Int16Array, bParent: Int32Array,
  }, 1 << 18);
  const At = new Table({
    aStop: Int32Array, aVeh: Uint8Array, aTime: Int32Array, aAlpha: Int32Array, aWalkAfter: Int32Array,
    aParent: Int32Array, aWalk: Int32Array, aTau: Int32Array,
  }, 1 << 18);

  const Bl = new Int32Array((K + 1) * nPhys).fill(NONE); const BlE = new Int32Array((K + 1) * nPhys).fill(-1);
  const Al = new Int32Array(K * nPhys).fill(NONE); const AlE = new Int32Array(K * nPhys).fill(-1);
  const markA = new Uint8Array(nPhys); const listA = new Int32Array(nPhys); let nA = 0;
  const markB = new Uint8Array(nPhys); const listB = new Int32Array(nPhys); let nB = 0;
  const patMax = new Int32Array(nPat).fill(-1); const patList = new Int32Array(nPat);
  let iterations = 0; let scans = 0;

  let ei = 0;
  while (ei < ev.length) {
    const alpha = Math.floor(ev[ei] / nPhys);
    iterations++;
    nA = 0;
    while (ei < ev.length && Math.floor(ev[ei] / nPhys) === alpha) {
      const q = ev[ei] - alpha * nPhys; ei++;
      const eq = egressOf[q];
      const cand = alpha - eq;
      if (cand <= Al[q]) continue;
      const a = At.alloc();
      At.aStop[a] = q; At.aVeh[a] = 0; At.aTime[a] = cand; At.aAlpha[a] = alpha; At.aWalkAfter[a] = eq;
      At.aParent[a] = -1; At.aWalk[a] = eq; At.aTau[a] = 0;
      for (let k = 0; k < K; k++) { const ix = k * nPhys + q; if (cand > Al[ix]) { Al[ix] = cand; AlE[ix] = a; } else break; }
      if (!markA[q]) { markA[q] = 1; listA[nA++] = q; }
    }

    for (let k = 1; k <= K && nA > 0; k++) {
      let nPL = 0;
      for (let m = 0; m < nA; m++) {
        const q = listA[m]; markA[q] = 0;
        for (let s = spStart[q]; s < spStart[q + 1]; s++) {
          const P = spPat[s]; const pos = spPos[s];
          if (pos === 0 || !(patFlags[patStopStart[P] + pos] & DROPOFF)) continue;
          if (patMax[P] < 0) patList[nPL++] = P;
          if (pos > patMax[P]) patMax[P] = pos;
        }
      }
      nA = 0;
      const aOff = (k - 1) * nPhys; const bOff = k * nPhys;
      const { aParent, aAlpha, aWalk, aWalkAfter, aVeh } = At;

      for (let pi = 0; pi < nPL; pi++) {
        const P = patList[pi]; const maxPos = patMax[P]; patMax[P] = -1;
        const ps = patStopStart[P]; const nTr = patNTrips[P]; const off = patTimeOff[P];
        scans++;
        let cur = -1; let curA = -1; let curAlpha = 0; let curWalk = 0; let curAlight = -1; let curVeh = 0;
        for (let i = maxPos; i >= 0; i--) {
          const p = patStops[ps + i]; const fl = patFlags[ps + i];
          if (cur >= 0 && (fl & PICKUP)) {
            const b = dep[off + i * nTr + cur];
            if (b > Bl[bOff + p] && curAlpha - b <= maxRide) {
              const e = Bt.alloc();
              Bt.bStop[e] = p; Bt.bVeh[e] = curVeh; Bt.bTime[e] = b; Bt.bAlpha[e] = curAlpha; Bt.bWalk[e] = curWalk;
              Bt.bTrip[e] = patTripStart[P] + cur; Bt.bBoard[e] = i; Bt.bAlight[e] = curAlight; Bt.bParent[e] = curA;
              for (let kk = k; kk <= K; kk++) { const ix = kk * nPhys + p; if (b > Bl[ix]) { Bl[ix] = b; BlE[ix] = e; } else break; }
              if (!markB[p]) { markB[p] = 1; listB[nB++] = p; }
            }
          }
          if (i > 0 && (fl & DROPOFF)) {
            const a = Al[aOff + p];
            if (a === NONE) continue;
            const col = off + i * nTr;
            let l = cur < 0 ? 0 : cur;
            if (arr[col + l] > a) continue;
            let h = nTr - 1;
            while (l < h) { const mid = (l + h + 1) >> 1; if (arr[col + mid] <= a) l = mid; else h = mid - 1; }
            const ae = AlE[aOff + p];
            const al = aParent[ae] < 0 ? arr[col + l] + aWalk[ae] : aAlpha[ae];
            if (al < lo) continue;
            const wa = aWalkAfter[ae];
            if (l > cur || al < curAlpha || (al === curAlpha && wa < curWalk)) {
              cur = l; curA = ae; curAlpha = al; curWalk = wa; curAlight = i; curVeh = aVeh[ae] + 1;
            }
          }
        }
      }

      // transfer footpaths: boarding at p is reachable from vehicles arriving at q
      if (k < K) {
        const { bAlpha, bWalk, bVeh } = Bt;
        for (let m = 0; m < nB; m++) {
          const p = listB[m]; markB[p] = 0;
          const e = BlE[bOff + p]; const b = Bl[bOff + p];
          const al = bAlpha[e]; const wa = bWalk[e]; const veh = bVeh[e];
          for (let f = fpStart[p]; f < fpStart[p + 1]; f++) {
            const cand = b - fpTau[f];
            if (al - cand > maxRide) continue;
            const q = fpFrom[f];
            if (cand <= Al[k * nPhys + q]) continue;
            const a = At.alloc();
            At.aStop[a] = q; At.aVeh[a] = veh; At.aTime[a] = cand; At.aAlpha[a] = al; At.aWalkAfter[a] = wa + fpWalk[f];
            At.aParent[a] = e; At.aWalk[a] = fpWalk[f]; At.aTau[a] = fpTau[f];
            for (let kk = k; kk < K; kk++) { const ix = kk * nPhys + q; if (cand > Al[ix]) { Al[ix] = cand; AlE[ix] = a; } else break; }
            if (!markA[q]) { markA[q] = 1; listA[nA++] = q; }
          }
        }
      } else {
        for (let m = 0; m < nB; m++) markB[listB[m]] = 0;
      }
      nB = 0;
    }
    for (let m = 0; m < nA; m++) markA[listA[m]] = 0;
    nA = 0;
  }
  Bt.trim(); At.trim();

  // stop index: entries per (stop, vehicles); each list ordered by exact cost α + T − 2·B (≥ 0), see evaluateOrigin
  const nBe = Bt.n;
  const nb = nPhys * K;
  const idxStart = new Int32Array(nb + 1);
  for (let e = 0; e < nBe; e++) idxStart[Bt.bStop[e] * K + Bt.bVeh[e]]++;
  for (let i = 1; i <= nb; i++) idxStart[i] += idxStart[i - 1];
  const fill = idxStart.slice(0, nb);
  const keys = new Float64Array(nBe);
  for (let e = 0; e < nBe; e++) {
    keys[fill[Bt.bStop[e] * K + Bt.bVeh[e] - 1]++] = (Bt.bAlpha[e] + T - 2 * Bt.bTime[e]) * ENTRY_MUL + e;
  }
  for (let b = 0; b < nb; b++) if (idxStart[b + 1] - idxStart[b] > 1) keys.subarray(idxStart[b], idxStart[b + 1]).sort();
  const idxEntry = new Int32Array(nBe);
  for (let i = 0; i < nBe; i++) idxEntry[i] = keys[i] % ENTRY_MUL;

  return {
    T, lo, K, nPhys,
    ...pick(Bt, ['bStop', 'bVeh', 'bTime', 'bAlpha', 'bWalk', 'bTrip', 'bBoard', 'bAlight', 'bParent']),
    ...pick(At, ['aStop', 'aVeh', 'aTime', 'aAlpha', 'aWalkAfter', 'aParent', 'aWalk', 'aTau']),
    idxStart, idxEntry,
    stats: { events: ev.length, iterations, patternScans: scans, bEntries: nBe, aEntries: At.n },
  };
}

function pick(t, names) {
  const o = {};
  for (const n of names) o[n] = t[n];
  return o;
}
