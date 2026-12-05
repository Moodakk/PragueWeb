#!/usr/bin/env node
// Installs the built Windows app for the current user (no admin rights) and puts a shortcut on the desktop.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from '../src/config.js';

const NAME = 'Де жити — MALO';
const HELP = `Встановлює зібрану Windows-програму для поточного користувача й додає ярлик «${NAME}» на робочий стіл.

  npm run install:win                          у %LOCALAPPDATA%\\Programs\\MaloCommute
  node scripts/install-win.js --dir D:\\Apps\\MaloCommute
  node scripts/install-win.js --no-data        не копіювати вже підготовлені дані

Спершу зберіть програму: npm run build:win. Повторний запуск оновлює встановлену програму; її папка data
(дані й журнали) лишається. Якщо даних там ще немає, копіюється активна версія з data\\
цього проєкту (≈ 120 МБ); інакше програма завантажить дані сама при першому запуску.`;

const args = process.argv.slice(2);
let dir = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'MaloCommute');
let copyData = true;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0); }
  else if (a === '--dir' && args[i + 1]) dir = path.resolve(args[++i]);
  else if (a === '--no-data') copyData = false;
  else { console.error(`Невідомий параметр: ${a}\n\n${HELP}`); process.exit(2); }
}
if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) { console.error('Встановлення працює лише у Windows.'); process.exit(2); }

const SRC = path.join(ROOT, 'dist', 'MaloCommute');
const DEV_DATA = path.join(ROOT, 'data');
const exe = path.join(dir, 'MaloCommute.exe');
const step = (s) => console.log(`• ${s}`);

// Hard links where possible (same disk: no extra space), copies otherwise.
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name); const b = path.join(to, e.name);
    if (e.isDirectory()) { copyTree(a, b); continue; }
    fs.rmSync(b, { force: true });
    try { fs.linkSync(a, b); } catch { fs.copyFileSync(a, b); }
  }
}

function seedData(data) {
  const current = JSON.parse(fs.readFileSync(path.join(DEV_DATA, 'current.json'), 'utf8'));
  copyTree(path.join(DEV_DATA, 'base', current.base), path.join(data, 'base', current.base));
  copyTree(path.join(DEV_DATA, 'versions', current.version), path.join(data, 'versions', current.version));
  for (const name of ['status.json', 'current.json']) {
    if (fs.existsSync(path.join(DEV_DATA, name))) fs.copyFileSync(path.join(DEV_DATA, name), path.join(data, name));
  }
}

// WScript.Shell writes the .lnk; the script goes in as -EncodedCommand and the values as environment variables,
// so Cyrillic names and paths with spaces need no quoting.
function desktopShortcut(target) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    "$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) ($env:MALO_LNK_NAME + '.lnk')",
    '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)',
    '$s.TargetPath = $env:MALO_LNK_TARGET',
    '$s.WorkingDirectory = Split-Path -Parent $env:MALO_LNK_TARGET',
    "$s.IconLocation = $env:MALO_LNK_TARGET + ',0'",
    '$s.Description = $env:MALO_LNK_DESC',
    '$s.Save()',
    '$lnk',
  ].join('\n');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8',
    env: { ...process.env, MALO_LNK_NAME: NAME, MALO_LNK_TARGET: target, MALO_LNK_DESC: 'Де жити: доїзд до MALO CLINIC Prague громадським транспортом' },
  }).trim();
}

try {
  if (!fs.existsSync(path.join(SRC, 'MaloCommute.exe'))) throw new Error('Спершу зберіть програму: npm run build:win');
  if (fs.existsSync(exe)) {
    try { fs.closeSync(fs.openSync(exe, 'r+')); } catch (err) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw new Error('Програма зараз відкрита: закрийте її вікно й повторіть.');
      throw err;
    }
  }

  step(`копіюю програму в ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) if (name !== 'data') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const name of fs.readdirSync(SRC)) if (name !== 'data') fs.cpSync(path.join(SRC, name), path.join(dir, name), { recursive: true });

  const data = path.join(dir, 'data');
  if (copyData && !fs.existsSync(path.join(data, 'current.json')) && fs.existsSync(path.join(DEV_DATA, 'current.json'))) {
    step('копіюю підготовлені дані (розклад, адреси, мережа)');
    seedData(data);
  }

  step('додаю ярлик на робочий стіл');
  const lnk = desktopShortcut(exe);
  // Explorer caches icons by path; this makes a reinstalled program show its current icon.
  try { execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ie4uinit.exe'), ['-show'], { stdio: 'ignore', timeout: 15000 }); } catch { /* cosmetic */ }

  console.log(`\nГотово.\nЯрлик: ${lnk}\nПрограма: ${exe}`);
} catch (err) {
  console.error(`\nВстановлення не вдалося: ${err.message}`);
  process.exit(1);
}
