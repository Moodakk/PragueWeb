import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { ROOT } from '../config.js';
import { openEngine, findCurrent, Lru } from '../engine/engine.js';
import { rankAll, rankingPayload, zoneDetail, cellsLayer, districtsLayer, linesLayer } from '../engine/ranking.js';
import { shortlistText, exportCsv, exportFileName, EXPORT_KINDS } from '../export.js';
import { readStatus } from '../import/pipeline.js';
import { intToIso, ymdToInt, zonedNow } from '../util/time.js';
import { log } from '../util/log.js';
import { Updater } from './updater.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
};
const COMPRESSIBLE = /^(text\/|application\/(json|manifest)|image\/svg)/;
const JSON_TYPE = 'application/json; charset=utf-8';

class HttpError extends Error {
  constructor(status, body) {
    super(body.message ?? body.error);
    this.status = status;
    this.body = body;
  }
}

const acceptsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');

function pack(value, type = JSON_TYPE) {
  const raw = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  return { raw, type, gz: raw.length > 1024 && COMPRESSIBLE.test(type) ? zlib.gzipSync(raw, { level: 6 }) : null };
}

function sendPacked(req, res, status, pk, headers = {}) {
  const gz = pk.gz && acceptsGzip(req);
  const body = gz ? pk.gz : pk.raw;
  res.writeHead(status, {
    'content-type': pk.type, 'content-length': body.length, 'x-content-type-options': 'nosniff',
    ...(pk.gz ? { vary: 'accept-encoding' } : {}), ...(gz ? { 'content-encoding': 'gzip' } : {}), ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Query parameters of the filters (long and short names). */
function queryParams(u) {
  const get = (...names) => {
    for (const n of names) { const v = u.get(n); if (v !== null && v !== '') return v; }
    return undefined;
  };
  return { date: get('date'), time: get('time'), maxMinutes: get('maxMinutes', 'max'), maxTransfers: get('maxTransfers', 'transfers'), sort: get('sort') };
}

function queryError(Q) {
  const body = { ...Q };
  if (Q.validFrom) { body.validFrom = intToIso(Q.validFrom); body.validTo = intToIso(Q.validTo); }
  if (Q.date) body.date = intToIso(Q.date);
  return new HttpError(Q.error === 'out_of_range' ? 422 : 400, body);
}

/**
 * The web application: JSON API over the routing engine, the Czech export and the static frontend.
 * Ranking payloads are cached per data version and query; a new data version replaces the engine and the caches.
 */
export function createApp(cfg, { updates = true, warm = true } = {}) {
  const state = { E: null, loadError: null, lastManual: 0 };
  const payloads = new Lru(24);
  const statics = new Map();
  const publicDir = path.join(ROOT, 'public');
  const roots = [
    { prefix: '/vendor/leaflet/', dir: path.join(ROOT, 'node_modules', 'leaflet', 'dist'), cache: 'public, max-age=604800' },
    { prefix: '/', dir: publicDir, cache: 'no-cache' },
  ];

  // Prepares the search index and the default ranking in the background so the first visitor does not wait.
  function warmUp(E) {
    const t = setTimeout(() => {
      if (state.E !== E) return;
      try {
        const t0 = Date.now();
        E.buildSearchIndex();
        const Q = E.query({});
        if (!Q.error && !payloads.get(`${Q.key}|ranking`)) payloads.set(`${Q.key}|ranking`, pack(rankingPayload(rankAll(E, Q))));
        log(`warm-up done in ${Date.now() - t0} ms`);
      } catch (err) {
        log(`warm-up failed: ${err.message}`);
      }
    }, 200);
    t.unref();
  }

  function load() {
    try {
      const E = openEngine(cfg);
      if (E !== state.E) {
        payloads.clear();
        state.E = E;
        log(E ? `data version ${E.id} (${intToIso(E.validFrom)} – ${intToIso(E.validTo)})` : 'no data yet: run `npm run import`');
        if (E && warm) warmUp(E);
      }
      state.loadError = null;
    } catch (err) {
      state.loadError = err.message;
      log(`data load failed: ${err.stack ?? err.message}`);
    }
  }
  load();

  const updater = updates ? new Updater(cfg, { onDone: (code) => { if (code === 0) load(); } }) : null;
  const watch = setInterval(() => {
    try {
      const cur = findCurrent(cfg);
      if (cur && cur.version !== state.E?.id) load();
    } catch { /* checked again on the next tick */ }
  }, 30 * 1000);
  watch.unref();
  updater?.start();

  const cached = (key, make, type) => {
    let pk = payloads.get(key);
    if (!pk) { pk = pack(make(), type); payloads.set(key, pk); }
    return pk;
  };

  function updateInfo() {
    const st = readStatus(cfg);
    const locked = fs.existsSync(path.join(cfg.paths.data, 'import.lock'));
    return {
      ...(updater ? updater.state() : { enabled: false, running: false }),
      importRunning: locked ? st.running ?? true : null,
      lastRun: st.lastRun ?? null, lastSuccess: st.lastSuccess ?? null, lastError: st.lastError ?? null,
    };
  }

  function meta() {
    const E = state.E;
    const base = { ready: !!E, update: updateInfo(), today: intToIso(zonedNow(cfg.timezone).date), clinic: { name: cfg.clinic.name, address: cfg.clinic.address } };
    if (!E) {
      return {
        ...base,
        message: state.loadError
          ? `Не вдалося завантажити дані: ${state.loadError}`
          : 'Дані ще не імпортовано. Запустіть «npm run import» або натисніть «Завантажити дані» (перше завантаження ≈ 1 ГБ).',
      };
    }
    const { VJ, BJ } = E;
    const fi = VJ.gtfs.feedInfo ?? {};
    return {
      ...base,
      version: E.id, created: VJ.created, activated: E.current?.activated ?? null,
      validFrom: intToIso(E.validFrom), validTo: intToIso(E.validTo),
      defaults: {
        date: intToIso(E.defaultDate()), time: cfg.defaults.arrivalTime, maxMinutes: cfg.defaults.maxMinutes,
        maxTransfers: cfg.defaults.maxTransfers, sort: cfg.defaults.sort,
      },
      limits: cfg.limits,
      earlyArrivalFlagMinutes: cfg.earlyArrivalFlagMinutes,
      boardingBufferSeconds: cfg.boardingBufferSeconds,
      method: {
        walkSpeedMps: cfg.walkSpeedMps, minTransferSeconds: cfg.minTransferSeconds,
        maxAccessWalkMinutes: cfg.maxAccessWalkMinutes, maxWalkOnlyMinutes: cfg.maxWalkOnlyMinutes,
        maxEgressWalkMinutes: cfg.maxEgressWalkMinutes, maxTransferWalkMinutes: cfg.maxTransferWalkMinutes,
        samplesPerCell: cfg.grid.samplesPerCell, snapMaxDistanceMeters: cfg.snap.maxDistanceMeters,
        updateDailyAt: cfg.update.dailyAt,
      },
      clinic: { ...base.clinic, lat: BJ.clinic.lat, lon: BJ.clinic.lon, entranceApproximate: !!VJ.clinicSnap?.approximate },
      cellSize: BJ.cellSize,
      sources: {
        gtfs: { url: cfg.sources.gtfsUrl, downloaded: VJ.gtfs.modified, publisher: fi.publisher ?? null, feedStart: fi.start ? intToIso(fi.start) : null, feedEnd: fi.end ? intToIso(fi.end) : null },
        ruian: { file: BJ.sources.ruian?.file ?? null, downloaded: BJ.sources.ruian?.modified ?? null },
        momc: { downloaded: BJ.sources.momc?.modified ?? null },
        osm: { file: BJ.sources.osm?.file ?? null, downloaded: BJ.sources.osm?.modified ?? null },
      },
      base: { id: BJ.id, created: BJ.created },
      counts: {
        districts: BJ.districts.length, addresses: BJ.stats.addresses, samples: BJ.stats.zoneSamples,
        cells: BJ.stats.cells, stopGroups: E.V.groupDist.filter((d) => d >= 0).length,
      },
    };
  }

  function rankingFor(E, u) {
    const Q = E.query(queryParams(u));
    if (Q.error) throw queryError(Q);
    return { Q, res: rankAll(E, Q) };
  }

  function exportKind(u) {
    const kind = u.get('kind') || 'zones';
    if (!EXPORT_KINDS.includes(kind)) throw new HttpError(400, { error: 'bad_kind', message: 'Невідомий тип списку.' });
    return kind;
  }

  function api(req, res, url) {
    const p = url.pathname; const u = url.searchParams;
    const E = state.E;
    const headers = { 'cache-control': 'no-store', ...(E ? { 'x-data-version': E.id } : {}) };
    const json = (status, obj) => sendPacked(req, res, status, pack(obj), headers);

    if (p === '/api/update') {
      if (req.method !== 'POST') throw new HttpError(405, { error: 'method', message: 'Потрібен POST.' });
      req.resume();
      if (req.headers['x-malo'] !== '1') throw new HttpError(403, { error: 'forbidden', message: 'Запит відхилено.' });
      if (!updater) throw new HttpError(503, { error: 'disabled', message: 'Оновлення вимкнено.' });
      if (updater.child) return json(409, { started: false, running: true, error: 'running', message: 'Оновлення вже виконується.' });
      if (Date.now() - state.lastManual < 2 * 60 * 1000) return json(429, { started: false, error: 'too_soon', message: 'Оновлення запускалося щойно; спробуйте за кілька хвилин.' });
      state.lastManual = Date.now();
      updater.run('manual');
      return json(202, { started: true, update: updateInfo() });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, { error: 'method', message: 'Метод не підтримується.' });
    if (p === '/api/meta') return json(200, meta());
    if (p === '/api/status') return json(200, { ready: !!E, version: E?.id ?? null, update: updateInfo() });
    if (!E) throw new HttpError(503, { error: 'not_ready', message: meta().message });

    switch (p) {
      case '/api/query': {
        const Q = E.query(queryParams(u));
        if (Q.error) throw queryError(Q);
        return sendPacked(req, res, 200, cached(`${Q.key}|ranking`, () => rankingPayload(rankAll(E, Q))), headers);
      }
      case '/api/zone': {
        const { Q, res: r } = rankingFor(E, u);
        const d = zoneDetail(E, Q, r, u.get('id'));
        if (!d) throw new HttpError(404, { error: 'not_found', message: 'Зону не знайдено.' });
        return json(200, d);
      }
      case '/api/route': {
        const Q = E.query(queryParams(u));
        if (Q.error) throw queryError(Q);
        const spec = {};
        for (const k of ['adm', 'sample', 'group', 'lat', 'lon']) { const v = u.get(k); if (v !== null && v !== '') spec[k] = v; }
        const out = E.route(spec, Q);
        if (out.error) throw new HttpError(out.error === 'not_found' ? 404 : out.error === 'no_street' ? 422 : 400, out);
        return json(200, out);
      }
      case '/api/search': {
        const q = (u.get('q') ?? '').slice(0, 100);
        const limit = Math.max(1, Math.min(30, Number(u.get('limit')) || 12));
        return json(200, q.trim().length < 2 ? [] : E.search(q, limit));
      }
      case '/api/geo/districts': return sendPacked(req, res, 200, cached(`${E.id}|districts`, () => districtsLayer(E)), headers);
      case '/api/geo/cells': return sendPacked(req, res, 200, cached(`${E.id}|cells`, () => cellsLayer(E)), headers);
      case '/api/geo/lines': {
        const date = u.get('date') ? ymdToInt(u.get('date')) : E.defaultDate();
        if (date === null) throw new HttpError(400, { error: 'bad_date', message: 'Невірна дата (очікується РРРР-ММ-ДД).' });
        if (date < E.validFrom || date > E.validTo) throw queryError({ error: 'out_of_range', date, validFrom: E.validFrom, validTo: E.validTo, message: 'Дата поза періодом дії розкладу.' });
        return sendPacked(req, res, 200, cached(`${E.id}|lines|${date}`, () => linesLayer(E, date)), headers);
      }
      case '/api/export.csv': {
        const kind = exportKind(u);
        const { res: r } = rankingFor(E, u);
        const name = exportFileName(kind, r.query, 'csv');
        return sendPacked(req, res, 200, pack(exportCsv(E, r, { kind }), 'text/csv; charset=utf-8'), {
          ...headers, 'content-disposition': `attachment; filename="${name}"`,
        });
      }
      case '/api/shortlist': {
        const kind = exportKind(u);
        const { res: r } = rankingFor(E, u);
        return sendPacked(req, res, 200, pack(shortlistText(E, r, { kind, limit: u.get('limit') }), 'text/plain; charset=utf-8'), headers);
      }
      default:
        throw new HttpError(404, { error: 'not_found', message: 'Невідомий запит.' });
    }
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, { error: 'method', message: 'Метод не підтримується.' });
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, { error: 'bad_path', message: 'Невірний шлях.' }); }
    if (rel.includes('\0')) throw new HttpError(400, { error: 'bad_path', message: 'Невірний шлях.' });
    const root = roots.find((r) => rel.startsWith(r.prefix));
    let file = path.join(root.dir, rel.slice(root.prefix.length) || 'index.html');
    if (!file.startsWith(root.dir + path.sep)) throw new HttpError(404, { error: 'not_found', message: 'Файл не знайдено.' });
    let st;
    try { st = fs.statSync(file); } catch { st = null; }
    if (st?.isDirectory()) { file = path.join(file, 'index.html'); try { st = fs.statSync(file); } catch { st = null; } }
    if (!st?.isFile()) throw new HttpError(404, { error: 'not_found', message: 'Файл не знайдено.' });
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = { 'cache-control': root.cache, etag };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    let pk = statics.get(file);
    if (!pk || pk.etag !== etag) {
      pk = { ...pack(fs.readFileSync(file), MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'), etag };
      statics.set(file, pk);
    }
    sendPacked(req, res, 200, pk, headers);
  }

  function handler(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
    try {
      if (!url) throw new HttpError(400, { error: 'bad_url', message: 'Невірна адреса.' });
      if (url.pathname.startsWith('/api/')) api(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log(`error ${req.method} ${req.url}: ${err.stack ?? err.message}`);
      const body = err instanceof HttpError ? err.body : { error: 'internal', message: `Внутрішня помилка сервера: ${err.message}` };
      if (!res.headersSent) sendPacked(req, res, status, pack(body), { 'cache-control': 'no-store', ...(state.E ? { 'x-data-version': state.E.id } : {}) });
      else res.destroy();
    }
  }

  const server = http.createServer(handler);
  server.keepAliveTimeout = 5000;
  return {
    server, state, updater, handler,
    // Re-reads the current data version immediately (the server also checks it every 30 s).
    reload: load,
    close() {
      clearInterval(watch);
      updater?.stop();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Starts listening; resolves with the app once the port is open. */
export function startServer(cfg, { port = cfg.server.port, host = cfg.server.host, updates = true, warm = true } = {}) {
  const app = createApp(cfg, { updates, warm });
  return new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, () => {
      app.server.off('error', reject);
      resolve(app);
    });
  });
}
