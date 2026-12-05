/**
 * Route choice for one origin from RAPTOR profiles, ordering rules and minute arithmetic.
 *
 * Duration = arrival at the clinic − leaving home (walk to the stop + boarding buffer + rides, transfers, waits, egress).
 * Limits are checked on exact seconds (3600 s passes, 3601 s fails); ordering uses whole minutes (rounded up).
 *
 * Choosing among departures of one origin: every candidate arrives by the deadline, so a shorter trip that leaves much
 * earlier is not better by itself. Time is compared as cost = trip minutes + minutes from leaving home to the deadline,
 * i.e. an earlier departure wins only if it shortens the trip by more than it moves the leaving time forward.
 */

export const SORTS = ['transfers', 'fastest'];

/** Query limits with defaults and upper bounds from the config. */
export function normalizeLimits(cfg, q = {}) {
  const d = cfg.defaults; const L = cfg.limits;
  const int = (v, def) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? def : Math.round(Number(v)));
  const maxMinutes = Math.min(L.maxMinutesUpperBound, Math.max(1, int(q.maxMinutes, d.maxMinutes)));
  const maxTransfers = Math.min(L.maxTransfersUpperBound, Math.max(0, int(q.maxTransfers, d.maxTransfers)));
  const sort = SORTS.includes(q.sort) ? q.sort : d.sort;
  return { maxMinutes, maxTransfers, sort, buffer: cfg.boardingBufferSeconds };
}

/** Displayed cost of a departure: trip minutes + minutes from the displayed leaving time to the deadline. */
export function routeCost(seconds, leave, deadline) {
  return Math.ceil(seconds / 60) + (deadline - Math.floor(leave / 60) * 60) / 60;
}

/**
 * Picks the best candidate of one sort mode for one origin; candidates are offered as plain numbers.
 * «transfers»: fewer transfers, then cost; «fastest»: cost, then transfers; ties: walk minutes, later leaving.
 * Without a deadline the cost is the plain trip duration (used for the shortest trip ignoring the limits).
 */
export class Pick {
  constructor(sort, deadline = null) {
    this.fewer = sort === 'transfers';
    this.T = deadline;
    this.has = false;
    this.entry = -1; this.stop = -1; this.access = 0; this.seconds = 0; this.minutes = 0; this.cost = 0;
    this.transfers = 0; this.walk = 0; this.walkMin = 0; this.leave = 0; this.arrive = 0;
  }

  offer(entry, stop, access, seconds, transfers, walk, leave, arrive) {
    const cost = this.T === null ? Math.ceil(seconds / 60) : routeCost(seconds, leave, this.T);
    const walkMin = Math.round(walk / 60);
    if (this.has) {
      let c = 0;
      if (this.fewer) c = transfers - this.transfers || cost - this.cost;
      else c = cost - this.cost || transfers - this.transfers;
      if (!c) c = walkMin - this.walkMin || this.leave - leave || seconds - this.seconds || walk - this.walk;
      if (c >= 0) return;
    }
    this.has = true;
    this.entry = entry; this.stop = stop; this.access = access; this.seconds = seconds; this.minutes = Math.ceil(seconds / 60);
    this.cost = cost; this.transfers = transfers; this.walk = walk; this.walkMin = walkMin; this.leave = leave; this.arrive = arrive;
  }

  result() {
    if (!this.has) return null;
    const { entry, stop, access, seconds, minutes, transfers, walk, leave, arrive } = this;
    return { entry, stop, access, seconds, minutes, transfers, walk, leave, arrive };
  }
}

/** Orders two route summaries (fields minutes, transfers, walk, leave, seconds) for the given sort mode. */
export function compareRoutes(a, b, sort) {
  let c = sort === 'transfers' ? a.transfers - b.transfers || a.minutes - b.minutes : a.minutes - b.minutes || a.transfers - b.transfers;
  if (!c) c = Math.round(a.walk / 60) - Math.round(b.walk / 60) || b.leave - a.leave || a.seconds - b.seconds;
  return c;
}

/**
 * Best routes of one origin for both sort modes.
 * Access stops are `stops[i]`, walking seconds `times[i]` for i in [a0, a1); `walkOnly` = seconds on foot (Infinity if too far).
 * The stop index lists the entries of every (stop, vehicles) by exact cost (α + T − 2·B); the displayed cost is never
 * below the exact one, so the scan stops once the exact cost passes the best displayed cost of that list.
 */
export function evaluateOrigin(R, stops, times, a0, a1, walkOnly, lim) {
  const { idxStart, idxEntry, bAlpha, bTime, bWalk, K, T } = R;
  const maxSec = lim.maxMinutes * 60;
  const maxVeh = Math.min(K, lim.maxTransfers + 1);
  const buf = lim.buffer;
  const pt = new Pick('transfers', T); const pf = new Pick('fastest', T);
  if (walkOnly <= maxSec) {
    pt.offer(-1, -1, walkOnly, walkOnly, 0, walkOnly, T - walkOnly, T);
    pf.offer(-1, -1, walkOnly, walkOnly, 0, walkOnly, T - walkOnly, T);
  }
  for (let i = a0; i < a1; i++) {
    const p = stops[i]; const w = times[i]; const c = w + buf;
    for (let v = 1; v <= maxVeh; v++) {
      const e = idxStart[p * K + v];
      let best = Infinity;
      for (let j = idxStart[p * K + v - 1]; j < e; j++) {
        const x = idxEntry[j];
        const b = bTime[x]; const a = bAlpha[x];
        if (a + T - 2 * b + 2 * c > best * 60) break;
        const d = a - b + c;
        if (d > maxSec) continue;
        const leave = b - c;
        const cost = routeCost(d, leave, T);
        if (cost < best) best = cost;
        const walk = w + bWalk[x];
        pt.offer(x, p, w, d, v - 1, walk, leave, a);
        pf.offer(x, p, w, d, v - 1, walk, leave, a);
      }
    }
  }
  return { transfers: pt.result(), fastest: pf.result() };
}

/**
 * Shortest trip of one origin ignoring the minute and transfer limits (explains why a place has no suitable route):
 * minimum duration, then fewer transfers. Scans every entry, so it does not depend on the stop index order.
 */
export function closestOrigin(R, stops, times, a0, a1, walkOnly, lim) {
  const { idxStart, idxEntry, bAlpha, bTime, bWalk, bVeh, K, T } = R;
  const pick = new Pick('fastest');
  if (Number.isFinite(walkOnly)) pick.offer(-1, -1, walkOnly, walkOnly, 0, walkOnly, T - walkOnly, T);
  for (let i = a0; i < a1; i++) {
    const p = stops[i]; const w = times[i]; const c = w + lim.buffer;
    for (let j = idxStart[p * K], e = idxStart[p * K + K]; j < e; j++) {
      const x = idxEntry[j];
      pick.offer(x, p, w, bAlpha[x] - bTime[x] + c, bVeh[x] - 1, w + bWalk[x], bTime[x] - c, bAlpha[x]);
    }
  }
  return pick.result();
}

/**
 * Splits `total` minutes among parts given in seconds (largest remainder), so the shown parts add up to the total.
 * Example: walk 900 s, wait 360 s, ride 1440 s, total 45 → [15, 6, 24].
 */
export function splitMinutes(parts, total) {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum <= 0) return parts.map((_, i) => (i === 0 ? total : 0));
  const exact = parts.map((p) => (p / sum) * total);
  const out = exact.map(Math.floor);
  let rest = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), parts[i], i]).sort((a, b) => b[0] - a[0] || b[1] - a[1] || a[2] - b[2]);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) out[order[k][2]]++;
  return out;
}

/** Displayed times: leave floored to the minute, duration rounded up, arrival = leave + duration (never after the deadline). */
export function displayTimes(leaveSec, seconds, deadline) {
  const minutes = Math.ceil(seconds / 60);
  const leave = Math.floor(leaveSec / 60) * 60;
  const arrive = leave + minutes * 60;
  return { minutes, leave, arrive, early: Math.max(0, Math.round((deadline - arrive) / 60)) };
}

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
