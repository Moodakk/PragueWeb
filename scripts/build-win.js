#!/usr/bin/env node
// Builds the portable Windows app: dist/MaloCommute (MaloCommute.exe + bundled Node.js + the app) and a zip of it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { ROOT } from '../src/config.js';
import { openZip } from '../src/util/zip.js';

const HELP = `Збирає Windows-застосунок: dist/MaloCommute/MaloCommute.exe і архів dist/MaloCommute-win-x64.zip.

  npm run build:win
  node scripts/build-win.js --no-zip   без архіву

Потрібні Windows x64, Node.js 22+ і інтернет при першій збірці (пакет WebView2 SDK ≈ 10 МБ).
Папка dist/MaloCommute/data (завантажені дані) між збірками зберігається.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(HELP); process.exit(0); }
const unknown = args.filter((a) => a !== '--no-zip');
if (unknown.length) { console.error(`Невідомі параметри: ${unknown.join(' ')}\n\n${HELP}`); process.exit(2); }
if (process.platform !== 'win32' || process.arch !== 'x64') { console.error('Збирати .exe можна лише у Windows x64.'); process.exit(2); }

const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'MaloCommute');
const CACHE = path.join(DIST, '.cache');
const WINDIR = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
const step = (s) => console.log(`• ${s}`);

// The favicon of the web app (3 × 3 travel-time tiles, the clinic in the middle) as a multi-size .ico.
const TILES = ['#66bd63', '#1a9850', '#a6d96a', '#1a9850', '#b3124e', '#66bd63', '#fee08b', '#66bd63', '#fdae61']
  .map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));

function iconPixel(u, v) {
  const col = Math.floor(u / 11); const row = Math.floor(v / 11);
  if (col > 2 || row > 2) return null;
  const x = u - col * 11; const y = v - row * 11; const r = 1.5;
  if (x >= 9 || y >= 9) return null;
  const dx = Math.max(r - x, 0, x - (9 - r)); const dy = Math.max(r - y, 0, y - (9 - r));
  return dx * dx + dy * dy <= r * r ? TILES[row * 3 + col] : null;
}

function png(size) {
  const stride = size * 4 + 1; const raw = Buffer.alloc(stride * size); const ss = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0; let g = 0; let b = 0; let n = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = iconPixel(((px + (sx + 0.5) / ss) / size) * 31, ((py + (sy + 0.5) / ss) / size) * 31);
          if (c) { r += c[0]; g += c[1]; b += c[2]; n++; }
        }
      }
      const o = py * stride + 1 + px * 4;
      if (n) raw.set([Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round((255 * n) / (ss * ss))], o);
    }
  }
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function ico(sizes) {
  const images = sizes.map((size) => ({ size, data: png(size) }));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const o = 6 + 16 * i;
    head[o] = size >= 256 ? 0 : size; head[o + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(data.length, o + 8); head.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

/** Microsoft.Web.WebView2 from NuGet (cached): the two .NET assemblies and the x64 loader. */
async function webView2Sdk() {
  const nupkg = path.join(CACHE, 'Microsoft.Web.WebView2.nupkg');
  if (!fs.existsSync(nupkg)) {
    step('завантажую WebView2 SDK з nuget.org');
    const res = await fetch('https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2');
    if (!res.ok) throw new Error(`nuget.org: HTTP ${res.status}`);
    fs.writeFileSync(nupkg, Buffer.from(await res.arrayBuffer()));
  }
  const zip = await openZip(nupkg);
  try {
    const pick = (re) => zip.names().filter((n) => re.test(n)).sort().pop();
    const files = {
      'Microsoft.Web.WebView2.Core.dll': pick(/^lib\/net4\d*\/Microsoft\.Web\.WebView2\.Core\.dll$/),
      'Microsoft.Web.WebView2.WinForms.dll': pick(/^lib\/net4\d*\/Microsoft\.Web\.WebView2\.WinForms\.dll$/),
      'WebView2Loader.dll': pick(/^runtimes\/win-x64\/native\/WebView2Loader\.dll$/),
      'licenses/WebView2-LICENSE.txt': pick(/^LICENSE\.txt$/i),
    };
    for (const [name, entry] of Object.entries(files)) {
      if (!entry) { if (name.startsWith('licenses/')) continue; throw new Error(`У пакеті WebView2 немає ${name}`); }
      fs.mkdirSync(path.dirname(path.join(OUT, name)), { recursive: true });
      await pipeline(await zip.stream(entry), fs.createWriteStream(path.join(OUT, name)));
    }
    const spec = zip.names().find((n) => n.endsWith('.nuspec'));
    let version = '?';
    if (spec) {
      const chunks = []; for await (const c of await zip.stream(spec)) chunks.push(c);
      version = /<version>([^<]+)<\/version>/.exec(Buffer.concat(chunks).toString('utf8'))?.[1] ?? '?';
    }
    return version;
  } finally {
    zip.close();
  }
}

const README = `Де жити: доїзд до MALO CLINIC у Празі — Windows-версія

1. Запустіть MaloCommute.exe. Якщо Windows покаже «Windows захистив ваш ПК», натисніть
   «Докладніше» → «Виконати в будь-якому разі» (програма не має платного цифрового підпису).
2. Під час першого запуску натисніть «Завантажити дані»: програма один раз завантажить близько 1 ГБ
   відкритих даних (розклад PID, адреси, карта) і підготує їх — це займе кілька хвилин.
3. Далі розклад оновлюється сам під час кожного запуску, якщо він застарів.

Дані зберігаються в папці data поруч із програмою (або в %LOCALAPPDATA%\\MaloCommute\\data, якщо ця
папка недоступна для запису). Журнал програми — data\\app.log, журнал оновлень — data\\update.log.
Папку програми можна переносити куди завгодно разом із папкою data.

Потрібно: Windows 10 або 11 (x64), Microsoft Edge WebView2 Runtime (уже є в Windows 11 і в оновленій
Windows 10; без нього карта відкриється у звичайному браузері).
`;

try {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(CACHE, { recursive: true });
  step('очищаю dist/MaloCommute (папка data лишається)');
  for (const name of fs.readdirSync(OUT)) {
    if (name === 'data') continue;
    try { fs.rmSync(path.join(OUT, name), { recursive: true, force: true }); } catch (err) {
      if (['EBUSY', 'EPERM'].includes(err.code)) throw new Error(`Файл зайнятий: ${name}. Закрийте MaloCommute.exe і повторіть.`);
      throw err;
    }
  }

  step('копіюю застосунок');
  const APP = path.join(OUT, 'app');
  const skip = /[\\/]node_modules[\\/](\.bin|\.package-lock\.json)$|[\\/]scripts[\\/]build-win\.js$/;
  for (const rel of ['package.json', 'config.json', 'README.md', 'scripts', 'src', 'public', 'node_modules']) {
    fs.cpSync(path.join(ROOT, rel), path.join(APP, rel), { recursive: true, filter: (src) => !skip.test(src) });
  }

  step(`копіюю Node.js ${process.version}`);
  fs.mkdirSync(path.join(OUT, 'runtime'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(OUT, 'runtime', 'node.exe'));
  const nodeLicense = path.join(path.dirname(process.execPath), 'LICENSE');
  fs.mkdirSync(path.join(OUT, 'licenses'), { recursive: true });
  if (fs.existsSync(nodeLicense)) fs.copyFileSync(nodeLicense, path.join(OUT, 'licenses', 'Node.js-LICENSE.txt'));

  const wv = await webView2Sdk();
  step(`WebView2 SDK ${wv}`);

  step('компілюю MaloCommute.exe');
  const csc = path.join(WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) throw new Error(`Не знайдено компілятор C# з .NET Framework 4: ${csc}`);
  const icon = path.join(CACHE, 'MaloCommute.ico');
  fs.writeFileSync(icon, ico([16, 20, 24, 32, 40, 48, 64, 256]));
  execFileSync(csc, [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    `/out:${path.join(OUT, 'MaloCommute.exe')}`, `/win32icon:${icon}`,
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    `/reference:${path.join(OUT, 'Microsoft.Web.WebView2.Core.dll')}`,
    `/reference:${path.join(OUT, 'Microsoft.Web.WebView2.WinForms.dll')}`,
    path.join(ROOT, 'windows', 'MaloCommute.cs'),
  ], { stdio: 'inherit' });

  fs.writeFileSync(path.join(OUT, 'README.txt'), `\ufeff${README.replace(/\n/g, '\r\n')}`);

  if (!args.includes('--no-zip')) {
    step('пакую архів');
    const zipFile = path.join(DIST, 'MaloCommute-win-x64.zip');
    fs.rmSync(zipFile, { force: true });
    execFileSync(path.join(WINDIR, 'System32', 'tar.exe'), ['-a', '-c', '-f', zipFile, '--exclude', 'MaloCommute/data', '-C', DIST, 'MaloCommute'], { stdio: 'inherit' });
    console.log(`\nАрхів: ${zipFile} (${(fs.statSync(zipFile).size / 1e6).toFixed(0)} МБ)`);
  }
  console.log(`Готово: ${path.join(OUT, 'MaloCommute.exe')}`);
} catch (err) {
  console.error(`\nЗбірка не вдалася: ${err.message}`);
  process.exit(1);
}
