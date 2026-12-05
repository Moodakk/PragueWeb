import { parentPort, workerData } from 'node:worker_threads';
import { Dijkstra } from './walkgraph.js';

// Runs bounded multi-source Dijkstra searches over a shared CSR graph and reports reached "target" vertices.
const { start, to, time, target, nV } = workerData;
const csr = { start, to, time };
const dij = new Dijkstra(nV);

parentPort.on('message', ({ chunk, jobs, maxT }) => {
  const counts = new Int32Array(jobs.length);
  let outT = new Int32Array(4096); let outS = new Float32Array(4096); let n = 0;
  jobs.forEach((sources, j) => {
    const before = n;
    dij.run(csr, sources, maxT, (v, t) => {
      const s = target[v];
      if (s < 0) return;
      if (n === outT.length) {
        const a = new Int32Array(n * 2); a.set(outT); outT = a;
        const b = new Float32Array(n * 2); b.set(outS); outS = b;
      }
      outT[n] = s; outS[n] = t; n++;
    });
    counts[j] = n - before;
  });
  const targets = outT.slice(0, n); const times = outS.slice(0, n);
  parentPort.postMessage({ chunk, counts, targets, times }, [counts.buffer, targets.buffer, times.buffer]);
});
