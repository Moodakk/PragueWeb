const t0 = Date.now();

export function log(...args) {
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
  console.log(`[${s}s]`, ...args);
}

export function timer(label) {
  const start = Date.now();
  return (extra = '') => log(`${label} ${extra} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}
