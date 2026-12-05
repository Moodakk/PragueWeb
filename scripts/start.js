#!/usr/bin/env node
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server/server.js';

const HELP = `Вебзастосунок «Доїзд до MALO CLINIC».

  npm start                    http://127.0.0.1:8080
  node scripts/start.js --port 3000 --host 0.0.0.0
  node scripts/start.js --no-update   без щоденного автоматичного оновлення розкладу

Змінні середовища: PORT, HOST, MALO_DATA_DIR.`;

const args = process.argv.slice(2);
const opts = { updates: true };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0); }
  else if (a === '--port') opts.port = Number(args[++i]);
  else if (a === '--host') opts.host = args[++i];
  else if (a === '--no-update') opts.updates = false;
  else { console.error(`Невідомий параметр: ${a}\n\n${HELP}`); process.exit(2); }
}
if (opts.port !== undefined && !(Number.isInteger(opts.port) && opts.port > 0 && opts.port < 65536)) {
  console.error('Невірний порт.'); process.exit(2);
}

const cfg = loadConfig();
try {
  const app = await startServer(cfg, opts);
  const { address, port } = app.server.address();
  const shown = address === '0.0.0.0' || address === '::' ? 'localhost' : address.includes(':') ? `[${address}]` : address;
  console.log(`Сервер працює: http://${shown}:${port}/`);
  if (!app.state.E) console.log('Даних ще немає: виконайте «npm run import» (або натисніть «Завантажити дані» на сторінці).');
  const stop = () => { app.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (err) {
  console.error(err.code === 'EADDRINUSE' ? `Порт уже зайнятий. Запустіть з іншим портом: node scripts/start.js --port 8081` : err.stack ?? err.message);
  process.exit(1);
}
