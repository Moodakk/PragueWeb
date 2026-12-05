import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object'
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

export function loadConfig(overrides = {}) {
  const file = path.join(ROOT, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const local = path.join(ROOT, 'config.local.json');
  let merged = fs.existsSync(local) ? deepMerge(cfg, JSON.parse(fs.readFileSync(local, 'utf8'))) : cfg;
  merged = deepMerge(merged, overrides);
  const dataDir = process.env.MALO_DATA_DIR ? path.resolve(process.env.MALO_DATA_DIR) : path.join(ROOT, 'data');
  merged.paths = {
    data: dataDir,
    downloads: path.join(dataDir, 'downloads'),
    bases: path.join(dataDir, 'base'),
    versions: path.join(dataDir, 'versions'),
    cache: path.join(dataDir, 'cache'),
    current: path.join(dataDir, 'current.json'),
    status: path.join(dataDir, 'status.json'),
  };
  if (process.env.PORT) merged.server.port = Number(process.env.PORT);
  if (process.env.HOST) merged.server.host = process.env.HOST;
  return merged;
}
