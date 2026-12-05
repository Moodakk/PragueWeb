import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A fresh data directory without any import: the server must start, explain what to do and serve the frontend.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'malo-test-'));
process.env.MALO_DATA_DIR = dataDir;
const { loadConfig } = await import('../src/config.js');
const { createApp } = await import('../src/server/server.js');

let app; let base;
before(async () => {
  app = createApp(loadConfig(), { updates: false, warm: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const get = (p, init) => fetch(base + p, init);
const status = async (p, init) => { const r = await get(p, init); await r.arrayBuffer(); return r.status; };

test('without data the API explains how to import and refuses queries', async () => {
  const meta = await (await get('/api/meta')).json();
  assert.equal(meta.ready, false);
  assert.match(meta.message, /npm run import/);
  assert.equal(meta.clinic.name, 'MALO CLINIC Prague');

  const q = await get('/api/query?date=2026-12-07&time=08:00');
  assert.equal(q.status, 503);
  assert.equal((await q.json()).error, 'not_ready');
  const st = await (await get('/api/status')).json();
  assert.deepEqual([st.ready, st.version], [false, null]);
});

test('frontend and Leaflet are served, compressed and cacheable', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<html lang="uk"/);

  const js = await get('/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-encoding'), 'gzip');
  await js.arrayBuffer();
  assert.equal(await status('/app.js', { headers: { 'if-none-match': js.headers.get('etag') } }), 304);

  assert.equal(await status('/vendor/leaflet/leaflet.js'), 200);
});

test('paths outside the public folder and unknown files are not served', async () => {
  for (const p of ['/..%2fpackage.json', '/..%5cpackage.json', '/%2e%2e/config.json', '/vendor/leaflet/..%2f..%2fyauzl%2fpackage.json', '/nope.js']) {
    assert.equal(await status(p), 404, p);
  }
});

test('wrong methods and unauthorised update requests are rejected', async () => {
  assert.equal(await status('/api/meta', { method: 'PUT' }), 405);
  assert.equal(await status('/', { method: 'DELETE' }), 405);
  assert.equal(await status('/api/update'), 405);
  assert.equal(await status('/api/update', { method: 'POST' }), 403);
  assert.equal(await status('/api/update', { method: 'POST', headers: { 'x-malo': '1' } }), 503);
});
