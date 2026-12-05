import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { Dijkstra } from './walkgraph.js';

function shared(arr) {
  const out = new arr.constructor(new SharedArrayBuffer(arr.byteLength));
  out.set(arr);
  return out;
}

/**
 * Runs many bounded Dijkstra searches (each job = array of [vertex, startTime] sources) and returns,
 * per job, the reached target ids (target[v] >= 0) with their times, as CSR { start, ids, times }.
 * Results are ordered by job and, within a job, by settle order (ascending time).
 */
export async function multiSearch(csr, nV, target, jobs, maxT, { threads = Math.max(1, Math.min(15, os.cpus().length - 1)), chunkSize = 128 } = {}) {
  const nJobs = jobs.length;
  const chunks = [];
  for (let i = 0; i < nJobs; i += chunkSize) chunks.push([i, Math.min(nJobs, i + chunkSize)]);
  const results = new Array(chunks.length);
  if (threads <= 1 || nJobs < 2 * chunkSize) {
    const dij = new Dijkstra(nV);
    chunks.forEach(([a, b], c) => {
      const counts = new Int32Array(b - a); const ids = []; const times = [];
      for (let j = a; j < b; j++) {
        const before = ids.length;
        dij.run(csr, jobs[j], maxT, (v, t) => { if (target[v] >= 0) { ids.push(target[v]); times.push(t); } });
        counts[j - a] = ids.length - before;
      }
      results[c] = { counts, targets: Int32Array.from(ids), times: Float32Array.from(times) };
    });
  } else {
    const data = { start: shared(csr.start), to: shared(csr.to), time: shared(csr.time), target: shared(target), nV };
    const workers = [];
    let next = 0;
    await new Promise((resolve, reject) => {
      let active = 0;
      const feed = (w) => {
        if (next >= chunks.length) { if (active === 0) resolve(); return; }
        const c = next++;
        active++;
        w.postMessage({ chunk: c, jobs: jobs.slice(chunks[c][0], chunks[c][1]), maxT });
      };
      for (let i = 0; i < Math.min(threads, chunks.length); i++) {
        const w = new Worker(new URL('./dijkstra-worker.js', import.meta.url), { workerData: data });
        w.on('message', (msg) => { results[msg.chunk] = msg; active--; feed(w); });
        w.on('error', reject);
        workers.push(w);
      }
      for (const w of workers) feed(w);
    });
    await Promise.all(workers.map((w) => w.terminate()));
  }
  const start = new Int32Array(nJobs + 1);
  let total = 0;
  chunks.forEach(([a], c) => { results[c].counts.forEach((n, j) => { start[a + j] = total; total += n; }); });
  start[nJobs] = total;
  const ids = new Int32Array(total); const times = new Float32Array(total);
  chunks.forEach(([a], c) => { const off = start[a]; ids.set(results[c].targets, off); times.set(results[c].times, off); });
  return { start, ids, times };
}
