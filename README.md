# Де жити: доїзд до MALO CLINIC у Празі

Програма для тих, хто шукає житло в Празі й працюватиме в **MALO CLINIC Prague** (Kateřinská 487/18, Praha 2).
Вона показує на карті, звідки можна вчасно доїхати на роботу громадським транспортом: за справжнім розкладом
PID на вибраний день, від дверей до дверей, пішки вулицями, а не по прямій.

**Українська** · [English](#english) · [Česky](#česky)

![Карта Праги: кольором — скільки їхати до клініки](docs/map.png)

## Що вміє

- **Карта часу доїзду.** Прага поділена на квадрати 400 × 400 м: зелений — швидко, червоний — довго,
  сірий — не встигнете. Окремо — рейтинги 57 районів і всіх зупинок.
- **Перевірка конкретної квартири.** Введіть адресу (`Vinohradská 12`, можна без діакритики) або клацніть
  на карті — і побачите маршрут крок за кроком: коли вийти з дому, скільки йти, якою лінією їхати,
  де пересісти, о котрій будете в клініці. Під маршрутом — кнопка перевірки в IDOS.
- **Свої умови.** Дата, до котрої години треба бути на роботі, скільки хвилин максимум (типово 60)
  і скільки пересадок (типово до 2).
- **Для рієлтора.** Одна кнопка копіює короткий список підхожих районів чеською — для листа чи
  месенджера; є й повна таблиця CSV для Excel.
- **Три мови:** українська, чеська, англійська.
- **Свіжий розклад.** Поки програма відкрита, вона сама оновлює розклад PID.

![Маршрут від адреси: крок за кроком](docs/route.png)

## Як запустити (Windows)

1. Завантажте **[MaloCommute-win-x64.zip](https://github.com/Moodakk/PragueWeb/releases/latest/download/MaloCommute-win-x64.zip)**
   (≈ 36 МБ).
2. Розпакуйте архів у будь-яку папку (правий клік → «Видобути все…») і запустіть `MaloCommute.exe`.
   Якщо Windows покаже «Windows захистив ваш ПК» — натисніть «Докладніше» → «Виконати в будь-якому разі»
   (у програми немає платного цифрового підпису).
3. Під час першого запуску натисніть **«Завантажити дані»**: програма один раз завантажить близько 1 ГБ
   відкритих даних (розклад, адреси, карта) і підготує їх — це кілька хвилин. Далі все відкривається одразу.

Потрібно: Windows 10 або 11 (64-біт), близько 1,5 ГБ на диску й інтернет.
Ярлик на робочий стіл: правий клік на `MaloCommute.exe` → «Показати додаткові параметри» → «Надіслати» →
«Робочий стіл (створити ярлик)».

### macOS, Linux або з вихідного коду

Потрібен [Node.js](https://nodejs.org/) 20 або новіший:

```sh
git clone https://github.com/Moodakk/PragueWeb.git
cd PragueWeb
npm install
npm run import   # один раз: завантажує й готує дані (≈ 1 ГБ)
npm start        # відкрийте http://127.0.0.1:8080
```

## Варто знати

- Програма рахує за **плановим** розкладом: затримки й ремонти, оголошені пізніше, не враховано.
  Перед важливою поїздкою перевірте маршрут в IDOS.
- Це орієнтир, а не гарантія. Перед підписанням договору оренди проїдьте маршрут самі в той час,
  коли їздитимете на роботу.
- Звірка з IDOS на 9 маршрутах — розбіжність у межах кількох хвилин
  (див. [посібник](docs/GUIDE.md#перевірка)).

Як рахується час, налаштування, API й усі команди — у **[повному посібнику](docs/GUIDE.md)**.

Дані: розклад — [відкриті дані PID](https://pid.cz/o-systemu/opendata/) (ROPID, CC BY);
адреси й межі районів — [RÚIAN](https://vdp.cuzk.gov.cz/) © ČÚZK (CC BY 4.0);
вулиці й карта — © [учасники OpenStreetMap](https://www.openstreetmap.org/copyright) (ODbL).

---

## English

**Where to live: commuting to MALO CLINIC in Prague.** A map of Prague that shows where you can reach
MALO CLINIC (Kateřinská 487/18, Praha 2) on time by PID public transport, using the real timetable for the
chosen day, door to door. Rank 400 m squares, the 57 districts and all stops; check any address and see the
route step by step; copy a short list in Czech for an estate agent. The interface is in Ukrainian, Czech or
English (switch in the header).

**Windows:** download
[MaloCommute-win-x64.zip](https://github.com/Moodakk/PragueWeb/releases/latest/download/MaloCommute-win-x64.zip),
unzip it anywhere and run `MaloCommute.exe` (if SmartScreen warns: “More info” → “Run anyway”). On first
start press “Download data” (about 1 GB, a few minutes). **Other systems:** Node.js 20+, then
`npm install`, `npm run import`, `npm start` and open http://127.0.0.1:8080.

Planned timetable only; it is a guide, not a guarantee. Check important trips in IDOS.

## Česky

**Kde bydlet: dojíždění na MALO CLINIC v Praze.** Mapa Prahy ukazuje, odkud se na MALO CLINIC
(Kateřinská 487/18, Praha 2) dostanete včas veřejnou dopravou PID – podle skutečného jízdního řádu
na zvolený den, ode dveří ke dveřím. Pořadí čtverců 400 m, 57 městských částí a všech zastávek;
ověření libovolné adresy se spojem krok za krokem; krátký seznam pro makléře jedním kliknutím.
Rozhraní je v ukrajinštině, češtině nebo angličtině (přepínač v záhlaví).

**Windows:** stáhněte
[MaloCommute-win-x64.zip](https://github.com/Moodakk/PragueWeb/releases/latest/download/MaloCommute-win-x64.zip),
rozbalte kamkoli a spusťte `MaloCommute.exe` (pokud SmartScreen varuje: „Další informace“ → „Přesto spustit“).
Při prvním spuštění stiskněte „Stáhnout data“ (asi 1 GB, několik minut). **Jiné systémy:** Node.js 20+,
pak `npm install`, `npm run import`, `npm start` a otevřete http://127.0.0.1:8080.

Jen plánovaný jízdní řád; jde o orientační údaj, ne záruku. Důležité cesty si ověřte v IDOS.
