import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildBase } from './build-base.js';
import { buildVersion, versionHash, sha1File } from './build-version.js';
import { Engine } from '../engine/engine.js';
import { rankAll } from '../engine/ranking.js';
import { loadJson, saveJson } from '../util/binio.js';
import { log } from '../util/log.js';
import { addDays, zonedNow, intToIso } from '../util/time.js';

const USER_AGENT = 'malo-prague-commute/1.0';
const DAY = 86400000;

// ------------------------------------------------------------------ status

export function readStatus(cfg) {
  return loadJson(cfg.paths.status, {});
}

export function writeStatus(cfg, patch) {
  const next = { ...readStatus(cfg), ...patch };
  saveJson(cfg.paths.status, next);
  return next;
}

function acquireLock(cfg) {
  const file = path.join(cfg.paths.data, 'import.lock');
  fs.mkdirSync(cfg.paths.data, { recursive: true });
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = Number(fs.readFileSync(file, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive && pid !== process.pid) throw Object.assign(new Error(`Імпорт уже виконується (PID ${pid}).`), { code: 'LOCKED' });
    fs.writeFileSync(file, String(process.pid));
  }
  return () => fs.rmSync(file, { force: true });
}

// ------------------------------------------------------------------ downloads

async function download(url, dest, { check } = {}) {
  log(`download ${url}`);
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, redirect: 'follow', signal: AbortSignal.timeout(45 * 60 * 1000) });
  if (!res.ok || !res.body) throw Object.assign(new Error(`HTTP ${res.status}: ${url}`), { status: res.status });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
    check?.(part);
    fs.renameSync(part, dest);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
  log(`saved ${path.basename(dest)} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
  return dest;
}

function checkZip(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(4);
  try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`${path.basename(file)} is not a zip archive`);
}

function checkGeoJson(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(j.features) || !j.features.length) throw new Error('MOMC GeoJSON has no features');
}

function checkPbf(file) {
  if (fs.statSync(file).size < 1e6) throw new Error('OSM extract is too small');
}

const ageDays = (file) => (Date.now() - fs.statSync(file).mtimeMs) / DAY;

/** Last days of the previous two months (RÚIAN publishes the address file monthly). */
export function ruianDates(today) {
  const prev = addDays(Math.floor(today / 100) * 100 + 1, -1);
  return [prev, addDays(Math.floor(prev / 100) * 100 + 1, -1)];
}

async function ensureGtfs(cfg, { refresh, offline }) {
  const file = path.join(cfg.paths.downloads, 'PID_GTFS.zip');
  if (offline || (!refresh && fs.existsSync(file))) {
    if (!fs.existsSync(file)) throw new Error(`Немає файлу ${file}`);
    return { file, downloaded: false };
  }
  await download(cfg.sources.gtfsUrl, file, { check: checkZip });
  return { file, downloaded: true };
}

async function ensureRuian(cfg, { offline }) {
  const dir = cfg.paths.downloads;
  const local = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{8}_OB_ADR_csv\.zip$/.test(f)).sort().reverse() : []);
  if (!offline) {
    for (const date of ruianDates(zonedNow(cfg.timezone).date)) {
      const file = path.join(dir, `${date}_OB_ADR_csv.zip`);
      if (fs.existsSync(file)) return file;
      try {
        return await download(cfg.sources.ruianUrlPattern.replace('{date}', String(date)), file, { check: checkZip });
      } catch (err) {
        log(`RÚIAN ${date}: ${err.message}`);
      }
    }
  }
  const have = local();
  if (!have.length) throw new Error('Не вдалося отримати адреси RÚIAN.');
  return path.join(dir, have[0]);
}

async function ensureFile(cfg, url, file, check, { offline, maxAge }) {
  if (fs.existsSync(file) && (offline || ageDays(file) <= maxAge)) return file;
  if (offline) throw new Error(`Немає файлу ${file}`);
  try {
    return await download(url, file, { check });
  } catch (err) {
    if (fs.existsSync(file)) { log(`${err.message}; using the existing ${path.basename(file)}`); return file; }
    throw err;
  }
}

// ------------------------------------------------------------------ bases and versions

function listDirs(root, prefix, metaFile, binFile) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root)
    .filter((d) => d.startsWith(prefix) && fs.existsSync(path.join(root, d, metaFile)) && fs.existsSync(path.join(root, d, binFile)))
    .map((d) => {
      const meta = loadJson(path.join(root, d, metaFile));
      return { id: d, dir: path.join(root, d), created: Date.parse(meta.created) || 0, meta };
    })
    .sort((a, b) => b.created - a.created);
}

export const listBases = (cfg) => listDirs(cfg.paths.bases, 'base-', 'base.json', 'base.bin');
export const listVersions = (cfg) => listDirs(cfg.paths.versions, 'v-', 'version.json', 'version.bin');

async function makeBase(cfg, opts) {
  const dl = cfg.paths.downloads;
  const maxAge = cfg.update.baseMaxAgeDays;
  const ruianFile = await ensureRuian(cfg, opts);
  const momcFile = await ensureFile(cfg, cfg.sources.momcUrl, path.join(dl, 'momc.geojson'), checkGeoJson, { ...opts, maxAge });
  const pbfFile = await ensureFile(cfg, cfg.sources.osmUrl, path.join(dl, path.basename(new URL(cfg.sources.osmUrl).pathname)), checkPbf, { ...opts, maxAge });
  const tmpRoot = path.join(cfg.paths.bases, `.tmp-${process.pid}-${Date.now()}`);
  try {
    const r = await buildBase(cfg, { pbfFile, ruianFile, momcFile, outRoot: tmpRoot });
    const dir = path.join(cfg.paths.bases, r.id);
    if (!fs.existsSync(dir)) fs.renameSync(r.dir, dir);
    return listBases(cfg).find((b) => b.id === r.id);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ validation

/**
 * Control checks of a built version before it becomes active: the control stop reaches the clinic quickly,
 * the city-wide ranking has no calculation errors, every district has a result or a reason, enough points pass.
 */
export function validateVersion(cfg, id) {
  const V = cfg.validation;
  const E = new Engine(cfg, id);
  const date = E.defaultDate();
  const Q = E.query({ date: intToIso(date), time: V.time });
  if (Q.error) return { ok: false, problems: [`query: ${Q.message}`] };
  const problems = [];
  const controls = [];
  for (const c of V.controls) {
    const gi = E.VJ.groups.findIndex((g, i) => g.name === c.stop && E.V.groupDist[i] >= 0);
    if (gi < 0) { problems.push(`контрольну зупинку «${c.stop}» не знайдено`); continue; }
    const r = E.route({ group: gi }, Q);
    const m = r.main;
    controls.push({ stop: c.stop, minutes: m?.minutes ?? null, transfers: m?.transfers ?? null, lines: m?.lines ?? [], reason: r.reason ?? null });
    if (!m) problems.push(`«${c.stop}»: маршрут не знайдено (${r.reason})`);
    else if (m.minutes > c.maxMinutes) problems.push(`«${c.stop}»: ${m.minutes} хв > ${c.maxMinutes} хв`);
    else if (c.transit && m.kind !== 'transit') problems.push(`«${c.stop}»: очікувався маршрут транспортом`);
  }
  const res = rankAll(E, Q);
  const s = res.summary;
  const share = s.points.checked ? s.points.suitable / s.points.checked : 0;
  if (s.points.errors) problems.push(`${s.points.errors} помилок обчислення для адресних точок`);
  if (s.stops.errors) problems.push(`${s.stops.errors} помилок обчислення для зупинок`);
  if (share < V.minSuitableShare) problems.push(`придатних точок лише ${(share * 100).toFixed(1)} %`);
  const unexplained = res.districts.filter((d) => !d.ok && !d.reason).map((d) => d.name);
  if (unexplained.length) problems.push(`райони без результату й пояснення: ${unexplained.join(', ')}`);
  const errorDistricts = res.districts.filter((d) => d.reason?.kind === 'error').map((d) => d.name);
  if (errorDistricts.length) problems.push(`помилка обчислення в районах: ${errorDistricts.join(', ')}`);
  return {
    ok: !problems.length, problems, date, time: V.time, controls,
    summary: { districts: s.districts, zones: s.zones, points: s.points, stops: s.stops },
    validFrom: E.validFrom, validTo: E.validTo,
  };
}

// ------------------------------------------------------------------ retention

function prune(cfg, activeId) {
  const keep = Math.max(1, cfg.update.keepVersions ?? 3);
  const versions = listVersions(cfg);
  const kept = [versions.find((v) => v.id === activeId), ...versions.filter((v) => v.id !== activeId)].filter(Boolean).slice(0, keep);
  for (const v of versions) {
    if (kept.includes(v)) continue;
    fs.rmSync(v.dir, { recursive: true, force: true });
    log(`removed old version ${v.id}`);
  }
  const usedBases = new Set(kept.map((v) => v.meta.baseId));
  const bases = listBases(cfg);
  for (const b of bases.slice(1)) {
    if (usedBases.has(b.id)) continue;
    fs.rmSync(b.dir, { recursive: true, force: true });
    log(`removed old base ${b.id}`);
  }
  for (const root of [cfg.paths.versions, cfg.paths.bases]) {
    if (!fs.existsSync(root)) continue;
    for (const d of fs.readdirSync(root)) {
      const full = path.join(root, d);
      if (d.startsWith('.tmp-') && Date.now() - fs.statSync(full).mtimeMs > DAY) fs.rmSync(full, { recursive: true, force: true });
    }
  }
}

// ------------------------------------------------------------------ main entry

/**
 * Full import / daily update. Downloads sources, (re)builds the base when it is missing or too old,
 * builds the timetable version, validates it and only then switches data/current.json.
 * On any failure the active version stays untouched and the error is written to data/status.json.
 *
 * opts: { update, rebuildBase, offline, gtfsFile, force }
 */
export async function runImport(cfg, opts = {}) {
  const release = acquireLock(cfg);
  const started = new Date().toISOString();
  writeStatus(cfg, { running: { started, pid: process.pid, mode: opts.update ? 'update' : 'import' } });
  const previous = loadJson(cfg.paths.current, null);
  let built = null;
  try {
    // base
    let base = listBases(cfg)[0] ?? null;
    const tooOld = base && (Date.now() - base.created) / DAY > cfg.update.baseMaxAgeDays;
    if (!base || opts.rebuildBase || tooOld) {
      try {
        base = await makeBase(cfg, opts);
      } catch (err) {
        if (!base) throw err;
        log(`base rebuild failed (${err.message}); keeping ${base.id}`);
      }
    }

    // timetable
    let gtfs;
    if (opts.gtfsFile) gtfs = { file: path.resolve(opts.gtfsFile), downloaded: false };
    else gtfs = await ensureGtfs(cfg, { refresh: opts.update, offline: opts.offline });
    const hash8 = versionHash(cfg, base.id, sha1File(gtfs.file)).slice(0, 8);
    let version = listVersions(cfg).find((v) => v.id.endsWith(`-${hash8}`));
    if (!version) {
      const r = await buildVersion(cfg, { baseDir: base.dir, gtfsZip: gtfs.file, outRoot: cfg.paths.versions });
      version = listVersions(cfg).find((v) => v.id === r.id);
      built = r.id;
    }

    if (!opts.force && previous?.version === version.id) {
      const status = finish(cfg, started, { ok: true, action: 'unchanged', version: version.id, message: 'Розклад не змінився.' });
      return { ...status.lastRun, previous: previous.version };
    }

    log(`validating ${version.id}`);
    const check = validateVersion(cfg, version.id);
    for (const c of check.controls ?? []) log(`control ${c.stop}: ${c.minutes} min, ${c.transfers} transfers, ${c.lines.join(' → ')}`);
    log(`points ${check.summary?.points.suitable}/${check.summary?.points.checked}, districts ${JSON.stringify(check.summary?.districts)}`);
    if (!check.ok) {
      if (built) fs.rmSync(version.dir, { recursive: true, force: true });
      throw Object.assign(new Error(`Перевірка версії ${version.id} не пройшла: ${check.problems.join('; ')}`), { check });
    }

    const vj = version.meta;
    saveJson(cfg.paths.current, {
      version: version.id, base: vj.baseId, activated: new Date().toISOString(),
      validFrom: check.validFrom, validTo: check.validTo,
      gtfs: { sha1: vj.gtfs.sha1, modified: vj.gtfs.modified, size: vj.gtfs.size, feedInfo: vj.gtfs.feedInfo },
      check: { date: check.date, time: check.time, controls: check.controls, summary: check.summary },
    });
    prune(cfg, version.id);
    const status = finish(cfg, started, {
      ok: true, action: 'activated', version: version.id, previous: previous?.version ?? null,
      message: `Активовано версію ${version.id} (розклад ${intToIso(check.validFrom)} – ${intToIso(check.validTo)}).`,
    });
    return status.lastRun;
  } catch (err) {
    log(`IMPORT FAILED: ${err.stack ?? err.message}`);
    finish(cfg, started, { ok: false, action: 'failed', version: previous?.version ?? null, message: err.message, problems: err.check?.problems });
    throw err;
  } finally {
    release();
  }
}

function finish(cfg, started, run) {
  const now = new Date().toISOString();
  const patch = { running: null, lastRun: { started, finished: now, ...run } };
  if (run.ok) patch.lastSuccess = now; else patch.lastError = { at: now, message: run.message };
  return writeStatus(cfg, patch);
}
