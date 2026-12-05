#!/usr/bin/env node
// Imports / updates the data: node scripts/import.js [--update] [--rebuild-base] [--offline] [--gtfs file.zip] [--force]
import { loadConfig } from '../src/config.js';
import { runImport } from '../src/import/pipeline.js';

const HELP = `Використання: node scripts/import.js [параметри]

  (без параметрів)  завантажити відсутні джерела, зібрати базу й версію розкладу, перевірити та активувати
  --update          щоденне оновлення: завжди завантажити свіжий GTFS PID
  --rebuild-base    примусово перебудувати базу (адреси RÚIAN, межі MOMC, OSM)
  --offline         нічого не завантажувати, використати файли з data/downloads
  --gtfs <файл>     використати вказаний GTFS zip
  --force           перевірити й активувати версію, навіть якщо вона вже активна
`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
const opts = {
  update: args.includes('--update'),
  rebuildBase: args.includes('--rebuild-base'),
  offline: args.includes('--offline'),
  force: args.includes('--force'),
  gtfsFile: args.includes('--gtfs') ? args[args.indexOf('--gtfs') + 1] : null,
};
const known = new Set(['--update', '--rebuild-base', '--offline', '--force', '--gtfs', opts.gtfsFile]);
const unknown = args.filter((a) => !known.has(a));
if (unknown.length || (args.includes('--gtfs') && !opts.gtfsFile)) {
  console.error(`Невідомі параметри: ${unknown.join(' ') || '--gtfs без файлу'}\n\n${HELP}`);
  process.exit(2);
}

try {
  const run = await runImport(loadConfig(), opts);
  console.log(`\n${run.message}`);
  process.exit(0);
} catch (err) {
  console.error(`\nПомилка імпорту: ${err.message}\nАктивна версія даних не змінилася.`);
  process.exit(err.code === 'LOCKED' ? 3 : 1);
}
