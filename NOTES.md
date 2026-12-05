# Нотатки для продовження роботи

Журнал стану проєкту, щоб продовжити з будь-якого місця (зокрема після оновлення ліміту Copilot).
Оновлюйте розділ «Стан» після кожного кроку.

## Стан

| Що | Стан |
|---|---|
| Веб-застосунок (сервер Node.js + інтерфейс Leaflet) | готово, коміт `7e8fcdb` |
| `npm test` / `npm run verify` | 35/35 · 45 ✓ 1 ⚠ 0 ✗ |
| Windows-застосунок `.exe` (`npm run build:win`) | **готово й перевірено** (див. нижче) |
| Огляд структури, баги | див. «Огляд і виправлення» |

Остання перевірка `.exe` (2026-12-05, Windows x64, Node 24.14.1, WebView2 SDK 1.0.4370.26):
збірка за раз, архів 36 МБ; сервер відповідає за ~0,5 с; `/api/query` → 2300 зон, 57 районів,
1474 зупинки; вікно має заголовок і іконку застосунку; закриття вікна зупиняє `node.exe` і звільняє
порт 47318. Знімок вікна робити лише через `PrintWindow` (див. «Підказки»).

Локально `dist\MaloCommute\data` вже заповнено даними з `data\`: великі файли — жорсткі посилання
(місця не займають), JSON — копії. Тож програма на цьому ПК стартує одразу, без завантаження.

## Як усе влаштовано

```text
джерела (PID GTFS, RÚIAN адреси й MOMC, OSM PBF)
  └─ scripts/import.js → src/import/pipeline.js (runImport, блокування data/import.lock)
       ├─ база (раз на 35 днів): build-base.js — адреси → квадрати 400 м і точки перевірки, райони,
       │    пішохідна мережа (pbf.js + pbf-worker.js, walk-network.js, osm-tags.js) → data/base/base-*
       ├─ версія (щодня): build-version.js — розклад (gtfs-import.js), піші відстані
       │    (engine/parallel.js + dijkstra-worker.js), прив'язка зупинок (engine/attach.js) → data/versions/v-*
       └─ перевірка (config.validation) → data/current.json (зберігаються 3 версії)
  └─ src/engine/engine.js (openEngine: query, route, search)
       ├─ timetable.js, raptor.js — зворотний range-RAPTOR «бути до HH:MM»
       ├─ evaluate.js — правила вибору рейсу (Pick), journey.js — маршрут крок за кроком
       └─ ranking.js — рейтинг зон/районів/зупинок, шари карти, zoneDetail
  └─ src/server/server.js (HTTP API + статика), updater.js (щодня 04:30 + наздоганяння при старті)
  └─ public/ — інтерфейс (app.js, js/format.js, js/route-html.js, style.css)
src/export.js — CSV і список чеською; src/config.js — config.json + config.local.json + MALO_DATA_DIR
scripts/verify.js — критерії приймання; test/ — модульні тести (node --test)
windows/MaloCommute.cs + scripts/build-win.js — Windows-застосунок (нижче)
```

Деталі розрахунку, API й параметрів — у `README.md`.

## Windows-застосунок

**Рішення.** `MaloCommute.exe` — маленька програма на C# (WinForms + WebView2), яка:

1. визначає папку даних: `MALO_DATA_DIR` → `<папка exe>\data` (портативно) → якщо немає прав
   на запис, `%LOCALAPPDATA%\MaloCommute\data`;
2. запускає вбудований `runtime\node.exe app\scripts\start.js --host 127.0.0.1 --port 47318`
   (якщо порт зайнятий — будь-який вільний) без вікна консолі; вивід сервера → `data\app.log`;
3. показує карту у власному вікні WebView2 (профіль браузера — `data\webview`);
   посилання на IDOS тощо відкриваються у звичайному браузері; CSV зберігається в «Завантаження»;
4. при закритті вікна зупиняє сервер; Job Object гарантує, що сервер і процес оновлення не
   лишаться висіти навіть після аварії;
5. другий запуск з тієї ж папки лише виводить наявне вікно наперед (Mutex);
6. без WebView2 Runtime відкриває карту в браузері й показує маленьке вікно «не закривайте».

**Чому так.** Компілятор `csc.exe` (C# 5) уже є в кожній Windows 10/11 у складі .NET Framework 4.x —
нічого не треба встановлювати. Node SEA (один файл) не підходить без переписування: ESM,
worker_threads, дочірній процес імпорту, статичні файли. Electron — +150 МБ і складна збірка.

**Збірка:** `npm run build:win` (лише Windows x64) →

```text
dist/MaloCommute/
  MaloCommute.exe            лаунчер (іконка = фавікон застосунку)
  Microsoft.Web.WebView2.*.dll, WebView2Loader.dll   з NuGet (кеш у dist/.cache)
  runtime/node.exe           копія Node.js, яким запущено збірку
  app/                       package.json, config.json, scripts/, src/, public/, node_modules/
  licenses/, README.txt
  data/                      створюється при першому запуску; між збірками не стирається
dist/MaloCommute-win-x64.zip архів без data/ — для передачі іншим
```

Налагодження: `MaloCommute.exe --debug` вмикає DevTools (F12) у вікні.

## Огляд і виправлення

- Оновлення розкладу вже запускається без вікна консолі (`windowsHide` у `src/server/updater.js`).
- Сервер читає папку даних з `MALO_DATA_DIR` — лаунчер використовує це, змін у сервері не треба.
- **Виправлено:** на екранах із великим масштабом (тут 2560 px при ~250 %) вікно на 80 % ширини
  давало сторінці < 900 CSS px, і вона перемикалась у телефонний вигляд (карта зверху, список під нею,
  прокрутка сторінки). Тепер, якщо екран вужчий за 1600 CSS px, вікно відкривається на весь екран.
- Не переглянуто в цьому проході (бракувало ліміту): повне рев'ю `public/app.js` (~1700 рядків)
  і `src/import/*` на рідкісні помилки. Тести й `verify` проходять.

## Ідеї та відомі обмеження (backlog)

1. Немає цифрового підпису → SmartScreen попереджає при першому запуску (описано в README.txt).
2. Інсталятор / ярлик у меню «Пуск» (наприклад, Inno Setup) — зараз портативна папка.
3. Windows: `fs.renameSync` у `src/import/pipeline.js` може зрідка падати з EPERM, якщо антивірус
   тримає щойно записані файли → варто додати 3–5 повторів із паузою.
4. Оновлення даних іде лише поки програма відкрита (+ наздоганяння через 15 с після запуску).
5. Кнопка/посилання «поділитися» в десктоп-версії дає адресу `127.0.0.1` — працює лише на цьому ПК.
6. Збірка ARM64 не робилася (WebView2Loader і `/platform` зараз x64).
7. Вікно не запам'ятовує розмір і положення між запусками.

## Підказки для роботи в цьому середовищі

- Знімки екрана програми — тільки `PrintWindow(hwnd, hdc, 2)` по вікну `MaloCommute`;
  `CopyFromScreen` знімає те, що зверху (можуть потрапити чужі вікна).
- Запускайте node зі справжнього шляху `D:\UserData\vlad_\copilot-worktrees\…`, а не через
  `C:\Users\vlad_\copilot-worktrees` (це junction).
- PowerShell 5.1: без `&&`, `?.`, `??`; ланцюжки — через `;` та `if ($?) { … }`.
- `windows/MaloCommute.cs` компілюється C# 5: без `$"…"`, `?.`, `nameof`, `=>`-членів.
- Великі дані: `data/` (~1,1 ГБ) і `dist/` не в git.
