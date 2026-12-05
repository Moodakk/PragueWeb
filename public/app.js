// MALO commute map: filters, map layers, ranked lists and detail cards with routes. Talks to the JSON API of src/server.
/* global L */
import * as F from './js/format.js';
import { badge, badges, reasonText, routeHtml } from './js/route-html.js';
import { T, Tn, LANGS, getLang, setLang, translatePage } from './js/i18n.js';

const { esc, NBSP } = F;
const $ = (id) => document.getElementById(id);
const els = {
  fDate: $('fDate'), fWeekday: $('fWeekday'), fTime: $('fTime'), fMax: $('fMax'), fTr: $('fTr'), fSort: $('fSort'),
  q: $('q'), qList: $('qList'), dataInfo: $('dataInfo'), helpBtn: $('helpBtn'), notice: $('notice'),
  listView: $('listView'), summary: $('summary'), listFilter: $('listFilter'), copyBtn: $('copyBtn'), copyN: $('copyN'),
  csvBtn: $('csvBtn'), list: $('list'), detail: $('detail'), backBtn: $('backBtn'), mapBtn: $('mapBtn'), detailBody: $('detailBody'),
  side: $('side'), map: $('map'), pointBtn: $('pointBtn'), busy: $('busy'), busyText: $('busyText'),
  help: $('help'), helpBody: $('helpBody'), textDlg: $('textDlg'), textArea: $('textArea'), toast: $('toast'),
  clinicName: $('clinicName'), clinicAddr: $('clinicAddr'),
  tablist: document.querySelector('.tabs'), tabs: [...document.querySelectorAll('[data-tab]')], panel: $('panel'),
};
const mobile = matchMedia('(max-width: 900px)');

// Interface language: static texts of index.html, then the switcher (a choice reloads the page; filters stay in the URL).
translatePage();
$('langs').innerHTML = LANGS.map((l) => `<button type="button" lang="${l.id}" data-lang="${l.id}" title="${l.name}"`
  + ` aria-label="${l.name}" aria-pressed="${l.id === getLang()}">${l.code}</button>`).join('');
$('langs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-lang]');
  if (!b || b.dataset.lang === getLang()) return;
  setLang(b.dataset.lang, { persist: true });
  const url = new URL(location.href);
  url.searchParams.delete('lang');
  location.replace(url.href);
});
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const PAGE = 100;
const INK = '#131a24';
const GREY = '#868e96';
const TABS = ['zones', 'districts', 'stops'];

const S = {
  meta: null, version: null, seen: new Set(), update: null,
  filters: null, tab: 'zones', data: null, outOfRange: null, qError: null, stopsFor: null,
  zoneById: new Map(), districtByIndex: new Map(), stopByGroup: new Map(), cellRows: new Map(),
  cellLayers: new Map(), distLayers: new Map(), stopLayers: new Map(),
  lines: new Map(), linesCache: new Map(), linesKey: null,
  sel: null, pendingSel: null, shown: PAGE, filterText: '', hoverKey: null, listScroll: 0,
  zonePick: null, back: [], titles: new Map(),
  qCtl: null, qSeq: 0, dCtl: null, dSeq: 0, pCtl: null, pSeq: 0, sCtl: null, sResults: [], sQuery: '', sIdx: -1,
  pointMode: false, initialized: false, loadedOnce: false, busy: new Map(), pollT: 0, offline: false,
};

/** Mode, colour and night flag of a line (from the loaded line list; a ride step knows its own mode and colour). */
const lineOf = (l, step) => S.lines.get(String(l))
  ?? (step ? { mode: step.mode, color: step.color, night: F.guessLine(l).night } : F.guessLine(l));
const routeCtx = () => ({ lineOf, clinic: S.meta.clinic, method: S.meta.method ?? {} });

function debounce(fn, ms) {
  let t = 0;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  return d;
}

// ------------------------------------------------------------------ API

/** Server errors in the interface language: the server answers in Ukrainian, its error code says what happened. */
function serverMessage(status, body) {
  if (getLang() === 'uk' && body?.message) return body.message;
  switch (body?.error) {
    case 'bad_date': return T('Невірна дата (очікується РРРР-ММ-ДД).');
    case 'bad_time': return T('Невірний час прибуття (очікується ГГ:ХХ).');
    case 'out_of_range': return T('Дата поза періодом дії розкладу.');
    case 'not_found': return T('Не знайдено.');
    case 'no_street': return T('Поблизу немає вулиці чи пішохідної стежки в межах 150 м.');
    case 'bad_point': return T('Невірні координати.');
    case 'network': return T('Сервер недоступний. Перевірте, чи запущено «npm start», і спробуйте ще раз.');
    case 'bad_body': return T('Сервер повернув неочікувану відповідь.');
    case 'internal': return T('Внутрішня помилка сервера.');
    case 'running': return T('Оновлення вже виконується.');
    case 'too_soon': return T('Оновлення запускалося щойно; спробуйте за кілька хвилин.');
    case 'disabled': return T('Оновлення вимкнено.');
    default: return T('Помилка сервера ({status}).', { status });
  }
}

class ApiError extends Error {
  constructor(status, body) {
    super(serverMessage(status, body));
    this.status = status;
    this.body = body ?? {};
  }
}

async function api(path, { signal, method = 'GET', headers, text = false } = {}) {
  let res;
  try {
    res = await fetch(path, { signal, method, headers, cache: 'no-store' });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError(0, { error: 'network' });
  }
  noteVersion(res.headers.get('x-data-version'));
  let body = null;
  try {
    body = text && res.ok ? await res.text() : await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }
  if (!res.ok) throw new ApiError(res.status, body);
  if (body === null) throw new ApiError(res.status, { error: 'bad_body' });
  return body;
}

/** A data version not seen before (the server switched to fresh data): reload everything once. */
let versionTimer = 0;
function noteVersion(v) {
  if (!v || S.seen.has(v)) return;
  const first = S.seen.size === 0;
  S.seen.add(v);
  if (first) return;
  clearTimeout(versionTimer);
  versionTimer = setTimeout(() => {
    toast(T('Дані оновлено — результати перераховано за новим розкладом.'));
    loadAll();
  }, 400);
}

const qs = () => {
  const f = S.filters;
  return new URLSearchParams({ date: f.date, time: f.time, max: f.max, transfers: f.tr, sort: f.sort }).toString();
};

// ------------------------------------------------------------------ small UI services

let toastT = 0;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { els.toast.hidden = true; }, 4000);
}

function setBusy(key, text) {
  if (text) S.busy.set(key, text); else S.busy.delete(key);
  const last = [...S.busy.values()].pop();
  els.busy.hidden = !last;
  if (last) els.busyText.textContent = last;
}

let noticeId = null;
/** One notice at a time; `html` is trusted markup, `acts` = [[action, label, primary]]. */
function showNotice(id, kind, title, html, acts = []) {
  noticeId = id;
  els.notice.className = `notice${kind ? ` ${kind}` : ''}`;
  els.notice.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  els.notice.innerHTML = `<b>${esc(title)}</b>${html ? `<p>${html}</p>` : ''}${acts.length
    ? `<div class="acts">${acts.map(([act, label, primary]) => `<button type="button" class="btn small${primary ? ' primary' : ''}" data-act="${act}">${esc(label)}</button>`).join('')}</div>`
    : ''}`;
  els.notice.hidden = false;
}
function hideNotice(id) {
  if (id && noticeId !== id) return;
  els.notice.hidden = true;
  noticeId = null;
}

// ------------------------------------------------------------------ filters and URL

const validMax = (v) => /^\d+$/.test(String(v)) && Number(v) >= 1 && Number(v) <= (S.meta?.limits?.maxMinutesUpperBound ?? 90);

function cleanFilters(f) {
  const d = S.meta.defaults; const lim = S.meta.limits;
  const out = { date: F.validIso(f.date) ? f.date : d.date, time: F.validTime(f.time) ? f.time : d.time };
  out.max = validMax(f.max) ? Number(f.max) : d.maxMinutes;
  const tr = Number(f.tr);
  out.tr = f.tr !== '' && f.tr != null && Number.isInteger(tr) && tr >= 0 && tr <= lim.maxTransfersUpperBound ? tr : d.maxTransfers;
  out.sort = f.sort === 'transfers' || f.sort === 'fastest' ? f.sort : d.sort;
  return out;
}

/** URL first, then the last used filters, then the server defaults. A remembered date is reused only while it is still ahead and inside the timetable. */
function initFromUrl() {
  const P = new URLSearchParams(location.search);
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('malo.filters') || '{}') || {}; } catch { saved = {}; }
  const m = S.meta;
  const from = m.today > m.validFrom ? m.today : m.validFrom;
  const savedDate = F.validIso(saved.date) && saved.date >= from && saved.date <= m.validTo ? saved.date : null;
  const pick = (k) => P.get(k) ?? saved[k];
  S.filters = cleanFilters({ date: P.get('date') ?? savedDate ?? m.defaults.date, time: pick('time'), max: pick('max'), tr: pick('tr'), sort: pick('sort') });
  if (TABS.includes(P.get('tab'))) S.tab = P.get('tab');
  const sel = P.get('sel');
  if (sel && /^(z\d+|d\d+|s\d+|a\d+|p-?\d{1,3}(\.\d+)?,-?\d{1,3}(\.\d+)?)$/.test(sel)) S.pendingSel = sel;
  S.initialized = true;
}

function saveFilters() {
  try { localStorage.setItem('malo.filters', JSON.stringify(S.filters)); } catch { /* private mode */ }
}

function syncUrl() {
  if (!S.filters) return;
  const f = S.filters;
  const p = new URLSearchParams({ date: f.date, time: f.time, max: f.max, tr: f.tr, sort: f.sort });
  if (S.tab !== 'zones') p.set('tab', S.tab);
  if (S.sel) p.set('sel', S.sel);
  history.replaceState(null, '', `${location.pathname}?${p}`);
}

function setSortButtons(v) {
  for (const b of els.fSort.querySelectorAll('button')) {
    const on = b.dataset.v === v;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }
  els.fSort.dataset.value = v;
}

function writeFilters() {
  const f = S.filters; const m = S.meta;
  els.fDate.min = m.validFrom;
  els.fDate.max = m.validTo;
  els.fDate.value = f.date;
  els.fTime.value = f.time;
  els.fMax.max = m.limits.maxMinutesUpperBound;
  els.fMax.value = f.max;
  for (const o of els.fTr.options) o.disabled = Number(o.value) > m.limits.maxTransfersUpperBound;
  els.fTr.value = String(f.tr);
  setSortButtons(f.sort);
  updateWeekday();
  updateExport();
}

function updateWeekday() {
  const d = S.filters.date;
  const hol = F.isHoliday(d);
  els.fWeekday.textContent = `${F.weekdayTxt(d)}${hol ? `, ${T('свято')}` : ''}`;
  els.fWeekday.classList.toggle('weekend', hol || F.isWeekend(d));
  els.fWeekday.title = hol ? T('Державне свято в Чехії: розклад може відрізнятися від буднього')
    : F.isWeekend(d) ? T('Вихідний: діє розклад вихідного дня') : '';
}

function updateExport() {
  const ok = !!(S.data && S.filters);
  els.copyBtn.disabled = !ok;
  if (ok) {
    els.csvBtn.href = `/api/export.csv?kind=${S.tab}&${qs()}`;
    els.csvBtn.removeAttribute('aria-disabled');
  } else {
    els.csvBtn.removeAttribute('href');
    els.csvBtn.setAttribute('aria-disabled', 'true');
  }
}

/** Reads the inputs; incomplete values (typing in progress) are ignored until they become valid. */
function applyInputs() {
  if (!S.filters || !S.meta?.ready) return;
  const raw = { date: els.fDate.value, time: els.fTime.value, max: els.fMax.value, tr: els.fTr.value, sort: els.fSort.dataset.value };
  if (!F.validIso(raw.date) || !F.validTime(raw.time) || !validMax(raw.max)) return;
  const next = cleanFilters(raw);
  const prev = S.filters;
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  S.filters = next;
  filtersChanged(prev);
}

function setFilters(part) {
  const prev = S.filters;
  S.filters = cleanFilters({ ...prev, ...part });
  writeFilters();
  filtersChanged(prev);
}

async function filtersChanged(prev) {
  saveFilters();
  syncUrl();
  updateWeekday();
  updateExport();
  const linesChanged = prev.date !== S.filters.date || F.isNight(prev.time) !== F.isNight(S.filters.time);
  const res = await runQuery();
  if (res === 'stale') return;
  if (linesChanged) loadLines();
  if (S.sel) renderDetail({ from: 'refresh', fit: false });
}

// ------------------------------------------------------------------ map

const map = L.map(els.map, { minZoom: 9, maxZoom: 18, zoomSnap: 0.5, wheelPxPerZoomLevel: 100 }).setView([50.075, 14.44], 11);
map.attributionControl.setPrefix(false);
const OSM_ATTR = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
// Keyless tiles: CARTO now watermarks requests without an API key. The light variant is OSM, muted in CSS so the zone colours read first.
const baseLayers = {
  [T('Світла мапа')]: L.tileLayer(OSM_TILES, { maxZoom: 19, attribution: OSM_ATTR, className: 'tiles-muted' }),
  [T('Кольорова мапа')]: L.tileLayer(OSM_TILES, { maxZoom: 19, attribution: OSM_ATTR }),
};
baseLayers[T('Світла мапа')].addTo(map);
map.attributionControl.addAttribution(T('Розклад © PID (ROPID)'));
map.attributionControl.addAttribution(T('Адреси © ČÚZK RÚIAN'));
map.createPane('vec').style.zIndex = '410';
map.createPane('route').style.zIndex = '450';
const vecR = L.canvas({ pane: 'vec', tolerance: 2 });
const routeR = L.svg({ pane: 'route' });

const DIST_LINE = { stroke: true, color: '#3d4756', weight: 1, opacity: 0.55, fill: false, dashArray: null, interactive: false };
const cellG = L.featureGroup();
const distG = L.geoJSON(null, { renderer: vecR, ...DIST_LINE }).addTo(map);
const busG = L.featureGroup();
const railG = L.featureGroup().addTo(map);
const stopsG = L.featureGroup();
const routeG = L.featureGroup().addTo(map);
const markG = L.featureGroup().addTo(map);
const hoverG = L.featureGroup().addTo(map);
const ptsG = L.featureGroup().addTo(map);
let clinicMarker = null;
L.control.layers(baseLayers, { [T('Межі районів')]: distG, [T('Метро, трамваї, поїзди')]: railG, [T('Автобуси')]: busG }, { collapsed: true }).addTo(map);

/** Canvas draw order: cells, districts, buses, rail, stops, checked addresses of a zone (re-applied after a group is re-added). */
function restack() {
  for (const g of [cellG, distG, busG, railG, stopsG, ptsG]) if (map.hasLayer(g)) g.bringToFront();
}
map.on('overlayadd', restack);

const legendCtl = L.control({ position: 'bottomright' });
legendCtl.onAdd = () => {
  const div = L.DomUtil.create('div', `legend${mobile.matches ? ' collapsed' : ''}`);
  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  div.addEventListener('click', (e) => {
    const b = e.target.closest('.lg-toggle');
    if (!b) return;
    b.setAttribute('aria-expanded', String(!div.classList.toggle('collapsed')));
  });
  return div;
};
legendCtl.addTo(map);
const legendEl = legendCtl.getContainer();

function renderLegend() {
  const max = S.filters?.max ?? 60;
  const errs = (S.data?.summary.points.errors ?? 0) + (S.data?.summary.stops.errors ?? 0) > 0;
  const keys = [];
  if (S.tab === 'zones') {
    keys.push([`background:${GREY};opacity:.6`, T('жодна адреса не встигає')]);
    keys.push(['background:#f8f9fa;box-shadow:inset 0 0 0 1px #c3cad4', T('немає адрес')]);
    keys.push(['box-shadow:inset 0 0 0 1.5px #7048e8', T('прогалина в даних доріг')]);
    if (errs) keys.push(['background:rgba(180,35,24,.12);box-shadow:inset 0 0 0 1.5px #b42318', T('помилка розрахунку')]);
  } else if (S.tab === 'districts') {
    keys.push([`background:${GREY};opacity:.6`, T('жодна адреса не встигає')]);
  } else {
    keys.push(['background:#adb5bd;width:10px;border-radius:50%', T('немає маршруту в межах фільтрів')]);
  }
  const buffer = Math.round((S.meta?.boardingBufferSeconds ?? 120) / 60);
  const hint = S.tab === 'zones'
    ? T('Колір — типовий (медіанний) час від адрес квадрата {size}; насиченість — частка адрес, що встигають.', { size: `${S.meta?.cellSize ?? 400}${NBSP}${T('м')}` })
    : S.tab === 'districts'
      ? T('Колір — медіанний час від адрес району; насиченість — частка адрес, що встигають.')
      : T('Час від зупинки до клініки, з {buffer} запасу на посадку.', { buffer: F.minTxt(buffer) });
  const open = !legendEl.classList.contains('collapsed');
  legendEl.innerHTML = `<button type="button" class="lg-toggle lt" aria-expanded="${open}">${T('Час доїзду, хв')}</button>`
    + `<div class="body"><div class="ramp">${F.RAMP.map((c) => `<i style="background:${c}"></i>`).join('')}</div>`
    + `<div class="ticks">${F.rampTicks(max).map((t) => `<span>${t}</span>`).join('')}</div>`
    + `<div class="keys">${keys.map(([st, t]) => `<span><i style="${st}"></i>${t}</span>`).join('')}</div>`
    + `<div class="hint">${hint}</div></div>`;
}

// ------------------------------------------------------------------ map layers

const maxNow = () => S.data?.query.maxMinutes ?? S.filters?.max ?? 60;
const HIDDEN = { stroke: false, fill: false, interactive: false, dashArray: null };

function cellStyle(lay) {
  const r = S.cellRows.get(lay._cid); const f = lay._flags;
  const dim = S.tab === 'stops' ? 0.5 : 1;
  const interactive = S.tab === 'zones';
  const line = { stroke: true, color: '#fff', weight: 0.6, opacity: 0.9 * dim, dashArray: null, fill: true, interactive };
  if (r) {
    const [, points, ok, errors, med] = r;
    if (ok > 0) return { ...line, fillColor: F.rampColor(med, maxNow()), fillOpacity: (0.25 + 0.5 * (ok / points)) * dim };
    if (errors === points) return { ...line, color: '#b42318', weight: 1, opacity: 0.8 * dim, dashArray: '3 3', fillColor: '#b42318', fillOpacity: 0.12 * dim };
    return { ...line, fillColor: GREY, fillOpacity: 0.35 * dim };
  }
  if (f & 2) return { ...line, color: '#7048e8', weight: 1, opacity: 0.7 * dim, dashArray: '3 3', fillColor: '#7048e8', fillOpacity: 0.06 * dim };
  if (f & 1 && f & 4) return { ...line, stroke: false, fillColor: '#f8f9fa', fillOpacity: 0.45 * dim };
  return HIDDEN;
}

function styleCells() {
  if (S.tab === 'districts') return;
  for (const lay of S.cellLayers.values()) lay.setStyle(cellStyle(lay));
}

function distStyle(lay) {
  if (S.tab !== 'districts') return DIST_LINE;
  const d = S.districtByIndex.get(lay.feature.properties.index);
  if (!d) return DIST_LINE;
  const base = { stroke: true, color: '#fff', weight: 1.2, opacity: 1, dashArray: null, fill: true, interactive: true };
  return d.ok > 0
    ? { ...base, fillColor: F.rampColor(d.medMinutes, maxNow()), fillOpacity: 0.25 + 0.5 * d.share }
    : { ...base, fillColor: GREY, fillOpacity: 0.3 };
}

function styleDistricts() {
  distG.eachLayer((lay) => lay.setStyle(distStyle(lay)));
}

function buildCells(geo) {
  cellG.clearLayers();
  S.cellLayers.clear();
  for (const [id, s, w, n, e, flags] of geo.cells) {
    const lay = L.rectangle([[s, w], [n, e]], { renderer: vecR, ...HIDDEN });
    lay._cid = id;
    lay._flags = flags;
    S.cellLayers.set(id, lay);
    cellG.addLayer(lay);
  }
}

function buildDistricts(gj) {
  distG.clearLayers();
  S.distLayers.clear();
  distG.addData(gj);
  distG.eachLayer((lay) => S.distLayers.set(lay.feature.properties.index, lay));
}

function buildStops() {
  stopsG.clearLayers();
  S.stopLayers.clear();
  S.stopsFor = S.data;
  if (!S.data) return;
  const max = S.data.query.maxMinutes;
  const list = S.data.stops;
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    const lay = L.circleMarker([s.lat, s.lon], {
      renderer: vecR, radius: s.ok ? 4.5 : 3.5, color: '#fff', weight: 1, opacity: 1, fillOpacity: 1,
      fillColor: s.ok ? F.rampColor(s.minutes, max) : '#adb5bd',
    });
    lay._g = s.group;
    S.stopLayers.set(s.group, lay);
    stopsG.addLayer(lay);
  }
}

/** Shows the layers of the active tab and restyles them. */
function applyTabToMap() {
  if (S.tab === 'districts') {
    cellG.remove();
    if (!map.hasLayer(distG)) distG.addTo(map);
  } else if (!map.hasLayer(cellG)) cellG.addTo(map);
  if (S.tab === 'stops') {
    if (S.stopsFor !== S.data) buildStops();
    stopsG.addTo(map);
  } else stopsG.remove();
  styleCells();
  styleDistricts();
  restack();
  renderLegend();
}

function drawLines(lines, night) {
  railG.clearLayers();
  busG.clearLayers();
  const metro = [];
  const opt = { renderer: vecR, interactive: false, lineCap: 'round', lineJoin: 'round' };
  for (const l of lines) {
    if (l.night && !night) continue;
    const c = F.hex6(l.color) ?? F.MODE_COLORS[l.mode] ?? '#555555';
    if (l.mode === 'metro') { metro.push([l, c]); continue; }
    if (l.mode === 'bus' || l.mode === 'trolleybus') busG.addLayer(L.polyline(l.parts, { ...opt, color: c, weight: 1.2, opacity: 0.4 }));
    else if (l.mode === 'tram') railG.addLayer(L.polyline(l.parts, { ...opt, color: c, weight: 1.6, opacity: 0.45 }));
    else if (l.mode === 'train') railG.addLayer(L.polyline(l.parts, { ...opt, color: c, weight: 2, opacity: 0.5 }));
    else railG.addLayer(L.polyline(l.parts, { ...opt, color: c, weight: 1.6, opacity: 0.6, dashArray: l.mode === 'ferry' ? '4 4' : null }));
  }
  for (const [l] of metro) railG.addLayer(L.polyline(l.parts, { ...opt, color: '#fff', weight: 6, opacity: 1 }));
  for (const [l, c] of metro) railG.addLayer(L.polyline(l.parts, { ...opt, color: c, weight: 3.5, opacity: 1 }));
  restack();
}

/** PID lines of the chosen day (night lines only in the night window); also the source of line plate colours. */
async function loadLines() {
  if (!S.filters || !S.version) return;
  const night = F.isNight(S.filters.time);
  const date = S.filters.date;
  const key = `${S.version}|${date}|${night}`;
  if (S.linesKey === key) return;
  S.linesKey = key;
  const ck = `${S.version}|${date}`;
  let data = S.linesCache.get(ck);
  if (!data) {
    try {
      data = await api(`/api/geo/lines?date=${date}`);
    } catch {
      if (S.linesKey === key) S.linesKey = null;
      return;
    }
    S.linesCache.set(ck, data);
    if (S.linesCache.size > 4) S.linesCache.delete(S.linesCache.keys().next().value);
  }
  if (S.linesKey !== key) return;
  for (const l of data.lines) S.lines.set(String(l.line), { mode: l.mode, color: F.hex6(l.color) ?? F.MODE_COLORS[l.mode], night: !!l.night });
  drawLines(data.lines, night);
  renderList();
}

function placeClinic(c) {
  if (c?.lat == null) return;
  const ll = [c.lat, c.lon];
  if (clinicMarker) { clinicMarker.setLatLng(ll); return; }
  clinicMarker = L.marker(ll, {
    icon: L.divIcon({ className: 'clinic-pin', iconSize: [0, 0], html: '<span class="dot"></span><span class="tag">MALO CLINIC</span>' }),
    keyboard: false, interactive: false, zIndexOffset: 1000,
  }).addTo(map);
}

// tooltips and pointer interaction of the canvas layers

function cellTip(lay) {
  const r = S.cellRows.get(lay._cid); const z = S.zoneById.get(lay._cid);
  const head = z ? `<b>${esc(z.part)}</b>${z.district && z.district !== z.part ? ` <span class="tt-s">· ${esc(z.district)}</span>` : ''}` : `<b>${T(T('Квадрат 400 м'))}</b>`;
  if (!r) return `${head}<br><span class="tt-s">${lay._flags & 2 ? T('Адреси є, але в даних немає пішохідних шляхів до них') : T('Немає адрес')}</span>`;
  const [, points, ok, errors, med, mn, mx] = r;
  if (ok) {
    const range = mn !== mx ? ` (${mn}–${mx})` : '';
    return `${head}<br>${T('типово {min}{range} · встигають {ok} з {points} {addr}', { min: F.minTxt(Math.round(med)), range, ok, points, addr: F.addrWord(points) })}`;
  }
  if (errors === points) return `${head}<br><span class="tt-s">${T('Помилка розрахунку')}</span>`;
  return `${head}<br><span class="tt-s">${T('Жодна з {points} {addr} не встигає', { points, addr: F.addrWord(points) })}</span>`;
}

function distTip(lay) {
  const d = S.districtByIndex.get(lay.feature.properties.index);
  if (!d) return `<b>${esc(lay.feature.properties.name)}</b>`;
  const body = d.ok
    ? T('типово {min} · встигають {share} адрес', { min: F.minTxt(Math.round(d.medMinutes)), share: F.pct(d.share) })
    : `<span class="tt-s">${esc(reasonText(d.reason, S.data.query, S.meta.method))}</span>`;
  return `<b>${esc(d.name)}</b><br>${body}`;
}

function stopTip(lay) {
  const s = S.stopByGroup.get(lay._g);
  if (!s) return '';
  const body = s.ok
    ? `${F.minTxt(s.minutes)} · ${s.walkOnly ? T('пішки') : F.trTxt(s.transfers)} · ${T('відправлення {dep}', { dep: s.dep })}`
    : `<span class="tt-s">${s.error ? T('Помилка розрахунку') : esc(reasonText(s.reason, S.data.query, S.meta.method) || T('Немає маршруту'))}</span>`;
  return `<b>${esc(s.name)}</b><br>${body}`;
}

const tipOpts = { sticky: true, direction: 'top', offset: [0, -8], opacity: 1 };
cellG.bindTooltip(cellTip, tipOpts);
distG.bindTooltip(distTip, tipOpts);
stopsG.bindTooltip(stopTip, tipOpts);
cellG.on('click', (e) => { if (!S.pointMode) select(`z${e.layer._cid}`, { from: 'map' }); });
distG.on('click', (e) => { if (!S.pointMode && S.tab === 'districts') select(`d${e.layer.feature.properties.index}`, { from: 'map' }); });
stopsG.on('click', (e) => { if (!S.pointMode) select(`s${e.layer._g}`, { from: 'map' }); });
cellG.on('mouseover', (e) => hover(`z${e.layer._cid}`, 'map'));
distG.on('mouseover', (e) => { if (S.tab === 'districts') hover(`d${e.layer.feature.properties.index}`, 'map'); });
stopsG.on('mouseover', (e) => hover(`s${e.layer._g}`, 'map'));
for (const g of [cellG, distG, stopsG]) g.on('mouseout', () => hover(null, 'map'));

/** Outline of a zone, district or stop on the SVG pane (hover and selection). */
function outlineOf(key, style) {
  const id = Number(key.slice(1));
  const o = { renderer: routeR, interactive: false, fill: false, ...style };
  if (key[0] === 'z') { const lay = S.cellLayers.get(id); return lay ? L.rectangle(lay.getBounds(), o) : null; }
  if (key[0] === 'd') { const lay = S.distLayers.get(id); return lay ? L.polygon(lay.getLatLngs(), o) : null; }
  if (key[0] === 's') { const s = S.stopByGroup.get(id); return s ? L.circleMarker([s.lat, s.lon], { ...o, radius: 9 }) : null; }
  return null;
}

function hover(key, src) {
  if (S.pointMode && src === 'map' && key) return;
  if (S.hoverKey === key) return;
  S.hoverKey = key;
  hoverG.clearLayers();
  els.list.querySelector('.row.hl')?.classList.remove('hl');
  if (!key || key === S.sel) return;
  const o = outlineOf(key, { color: INK, weight: 2, opacity: 0.9, dashArray: '4 3' });
  if (o) hoverG.addLayer(o);
  if (src === 'map') els.list.querySelector(`.row[data-key="${key}"]`)?.classList.add('hl');
}

const FIT = { paddingTopLeft: [40, 60], paddingBottomRight: [40, 40], maxZoom: 16 };
/** fitBounds that keeps the fitted area out from under the legend (bottom right): it reserves a bottom or a right band, whichever allows the closer zoom. */
function fitClear(b, animate) {
  const tl = L.point(FIT.paddingTopLeft);
  const br = L.point(FIT.paddingBottomRight);
  const m = els.map.getBoundingClientRect();
  const g = legendEl.getBoundingClientRect();
  const size = map.getSize();
  let pad = br;
  if (g.width && g.height) {
    const opts = [
      L.point(br.x, Math.max(br.y, m.bottom - g.top + 8)),
      L.point(Math.max(br.x, m.right - g.left + 8), br.y),
    ].filter((p) => size.x - tl.x - p.x >= 120 && size.y - tl.y - p.y >= 120);
    let best = -Infinity;
    for (const p of opts) {
      const z = map.getBoundsZoom(b, false, tl.add(p));
      if (z > best) { best = z; pad = p; }
    }
  }
  map.fitBounds(b, { ...FIT, paddingBottomRight: pad, animate });
}
function fitPrague() {
  const b = distG.getBounds();
  if (b.isValid()) map.fitBounds(b, { padding: [16, 16] });
}

// ------------------------------------------------------------------ list, tabs, summary

/** Median transfers; a median between two whole numbers reads «0–1 пересадка». */
function trRange(m) {
  if (m == null) return '';
  if (Number.isInteger(m)) return F.trTxt(m);
  const hi = Math.ceil(m);
  return `${Math.floor(m)}–${hi}${NBSP}${Tn(hi, 'пересадка|пересадки|пересадок')}`;
}
/** Verb agreeing with a number: «підходить 21 зона», «підходять 22 зони». */
const fitsVerb = (n) => Tn(n, 'підходить|підходять|підходять');
const fitsVars = (n) => { const v = fitsVerb(n); return { fits: v, Fits: v[0].toUpperCase() + v.slice(1) }; };
const zoneName = (z) => z.part ?? z.district ?? T('Квадрат 400 м');

function chipHtml(min, max) {
  if (min == null) return '<span class="chip none" aria-hidden="true"><b>—</b></span>';
  const bg = F.rampColor(min, max);
  return `<span class="chip" style="background:${bg};color:${F.inkOn(bg)}"><b>${Math.round(min)}</b><small>${T('хв')}</small></span>`;
}

/** Where most addresses of a zone or district board (or that they walk). */
function topStopHtml(s) {
  if (!s) return '';
  if (s.walk) return `<span class="ln walk">${T('пішки')}</span><span>${T('до клініки')}</span>`;
  return `${s.lines.length ? `<span class="lines">${badges(s.lines, lineOf)}</span>` : ''}<span>${T('з {name}', { name: esc(s.name) })}</span>`;
}

const foldStops = (stops) => (stops ?? []).flatMap((s) => [s.walk ? T('пішки') : s.name, ...(s.lines ?? [])]);
/** Selection keys (`_k`) and folded filter text (`_f`) of every list item. */
function prepare(data) {
  for (const z of data.zones) {
    z._k = `z${z.id}`;
    z._f = F.foldKey([z.part, z.district, ...z.districts, ...z.streets, ...foldStops(z.stops)].join(' '));
  }
  for (const d of data.districts) {
    d._k = `d${d.index}`;
    d._f = F.foldKey([d.name, d.obvod, ...foldStops(d.stops)].join(' '));
  }
  for (const s of data.stops) {
    s._k = `s${s.group}`;
    s._f = F.foldKey([s.name, s.district, ...s.lines].join(' '));
  }
}

const shareHtml = (it) => `<b>${F.pct(it.share)}</b><small>${T('{ok} з {points} {addr}', { ok: it.ok, points: it.points, addr: F.addrWord(it.points) })}</small>`;

function zoneRowHtml(z) {
  const other = z.district && z.district !== z.part ? `<span class="muted"> · ${esc(z.district)}</span>` : '';
  const s0 = z.stops[0];
  const tr = s0?.walk && z.medTransfers === 0 ? '' : trRange(z.medTransfers);
  return {
    min: z.medMinutes,
    mid: `<span class="t">${esc(zoneName(z))}${other}</span>`
      + `${z.streets.length ? `<span class="s">${esc(z.streets.slice(0, 3).join(', '))}</span>` : ''}`
      + `<span class="m">${topStopHtml(s0)}${tr ? `<span>· ${tr}</span>` : ''}</span>`,
    side: shareHtml(z),
  };
}

function districtRowHtml(d, q) {
  const sub = [d.obvod && d.obvod !== d.name ? esc(d.obvod) : '', d.zoneCount ? T('{fits} {zones}', { fits: fitsVerb(d.zoneCount), zones: F.zonesTxt(d.zoneCount) }) : '']
    .filter(Boolean).join(' · ');
  const s0 = d.stops[0];
  const tr = s0?.walk && d.medTransfers === 0 ? '' : trRange(d.medTransfers);
  return {
    min: d.ok ? d.medMinutes : null,
    mid: `<span class="t">${esc(d.name)}</span>${sub ? `<span class="s">${sub}</span>` : ''}`
      + (d.ok
        ? `<span class="m">${topStopHtml(s0)}${tr ? `<span>· ${tr}</span>` : ''}</span>`
        : `<span class="why">${esc(reasonText(d.reason, q, S.meta.method))}</span>`),
    side: d.ok ? shareHtml(d) : '',
  };
}

function stopRowHtml(s, q) {
  const shown = s.lines.slice(0, 8);
  const more = s.lines.length - shown.length;
  let why;
  if (s.ok) why = s.walkOnly ? T('пішки до клініки') : `${F.trTxt(s.transfers)}${s.line ? ` · ${T('спочатку {line}', { line: badge(s.line, lineOf(s.line)) })}` : ''}`;
  else why = s.error ? T('Помилка розрахунку') : esc(reasonText(s.reason, q, S.meta.method) || T('Немає маршруту'));
  return {
    min: s.ok ? s.minutes : null,
    mid: `<span class="t">${esc(s.name)}</span>${s.district ? `<span class="s">${esc(s.district)}</span>` : ''}`
      + `${shown.length ? `<span class="m"><span class="lines">${badges(shown, lineOf)}</span>${more > 0 ? `<span>+${more}</span>` : ''}</span>` : ''}`
      + `<span class="why">${why}</span>`,
    side: s.ok ? `<b>${s.dep}</b><small>${T('старт')}</small>` : '',
  };
}

const ROWS = { zones: zoneRowHtml, districts: districtRowHtml, stops: stopRowHtml };

function rowHtml(it, q) {
  const r = ROWS[S.tab](it, q);
  return `<li><button type="button" class="row" data-key="${it._k}">`
    + `${chipHtml(r.min, q.maxMinutes)}<span class="mid">${r.mid}</span><span class="side-num">${r.side}</span></button></li>`;
}

const SKEL_W = [[72, 44, 58], [56, 68, 40], [80, 36, 54], [62, 52, 46], [74, 40, 64], [50, 60, 38]];
const EMPTY = {
  zones: T('<b>Жодна зона не встигає</b>Збільште кількість хвилин, дозвольте більше пересадок або оберіть пізніший час прибуття.'),
  districts: T('<b>Немає районів</b>Список районів порожній.'),
  stops: T('<b>Немає зупинок</b>У межах Праги не знайдено зупинок PID.'),
};

function renderList() {
  const list = els.list;
  if (!S.data) {
    list.classList.remove('stale');
    if (S.outOfRange || S.qError || S.offline || S.meta?.ready === false) {
      list.removeAttribute('aria-busy');
      list.innerHTML = '';
      return;
    }
    list.setAttribute('aria-busy', 'true');
    list.innerHTML = SKEL_W.map(([a, b, c]) => `<li class="skel" aria-hidden="true"><i></i><i style="width:${a}%"></i><i style="width:${b}%"></i><i style="width:${c}%"></i></li>`).join('');
    return;
  }
  list.removeAttribute('aria-busy');
  const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const ft = S.filterText.trim();
  const items = S.data[S.tab];
  const rows = ft ? items.filter((it) => F.matchFolded(it._f, ft)) : items;
  if (!rows.length) {
    list.innerHTML = `<li class="empty-list">${ft ? T('<b>Нічого не знайдено</b>Спробуйте іншу назву або очистьте фільтр.') : EMPTY[S.tab]}</li>`;
    return;
  }
  const q = S.data.query;
  const n = Math.min(rows.length, S.shown);
  const html = [];
  for (let i = 0; i < n; i++) html.push(rowHtml(rows[i], q));
  if (rows.length > n) {
    html.push(`<li class="more"><button type="button" class="btn" data-more>${T('Показати ще {n} (залишилось {left})', { n: Math.min(PAGE, rows.length - n), left: F.nf(rows.length - n) })}`
      + '</button></li>');
  }
  list.innerHTML = html.join('');
  if (focusKey) list.querySelector(`.row[data-key="${focusKey}"]`)?.focus({ preventScroll: true });
}

function renderSummary() {
  const d = S.data;
  for (const t of els.tabs) {
    const sm = d?.summary;
    const v = !sm ? null : t.dataset.tab === 'zones' ? sm.zones.suitable : t.dataset.tab === 'districts' ? sm.districts.withResult : sm.stops.nodesSuitable;
    t.querySelector('.cnt').textContent = v == null ? '' : F.nf(v);
  }
  if (!d) { els.summary.innerHTML = ''; return; }
  const sm = d.summary; const q = d.query;
  let main; let errors = sm.points.errors;
  if (S.tab === 'zones') {
    const n = sm.zones.suitable; const m = sm.zones.withAddresses;
    main = n
      ? T('{Fits} <b>{n}</b> з {m} {zones}, де є адреси', { ...fitsVars(n), n: F.nf(n), m: F.nf(m), zones: Tn(m, 'зони|зон|зон') })
      : T('Жодна з {m} {zones}, де є адреси, не встигає', { m: F.nf(m), zones: Tn(m, 'зони|зон|зон') });
  } else if (S.tab === 'districts') {
    const t = sm.districts.total;
    main = T('Адреси, що встигають, є в <b>{n}</b> з {m} {districts}', { n: F.nf(sm.districts.withResult), m: t, districts: Tn(t, 'району|районів|районів') });
  } else {
    const n = sm.stops.nodesSuitable; const m = sm.stops.nodesInPrague;
    main = T('{Fits} <b>{n}</b> з {m} {stops} Праги', { ...fitsVars(n), n: F.nf(n), m: F.nf(m), stops: Tn(m, 'зупинки|зупинок|зупинок') });
    errors = sm.stops.errors;
  }
  const cond = T('прибуття до {time}, {day} · до {limit} · {transfers}', {
    time: q.time, day: F.dayTxt(F.intIso(q.date)), limit: F.minTxt(q.maxMinutes), transfers: F.upToTr(q.maxTransfers),
  });
  els.summary.innerHTML = `<div>${main}</div><div class="muted">${cond}${errors ? ` · ${T('помилок розрахунку: {n}', { n: errors })}` : ''}</div>`;
}

const PLACEHOLDER = {
  zones: T('Фільтр: частина міста, вулиця, зупинка, лінія…'),
  districts: T('Фільтр: район, зупинка, лінія…'),
  stops: T('Фільтр: зупинка, район, лінія…'),
};

function syncTabs() {
  for (const t of els.tabs) {
    const on = t.dataset.tab === S.tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  }
  els.panel.setAttribute('aria-labelledby', `tab-${S.tab}`);
  els.listFilter.placeholder = PLACEHOLDER[S.tab];
}

function setTab(tab) {
  if (!TABS.includes(tab) || tab === S.tab) return;
  S.tab = tab;
  S.shown = PAGE;
  syncTabs();
  hover(null);
  applyTabToMap();
  renderList();
  renderSummary();
  updateExport();
  syncUrl();
  if (!mobile.matches) els.side.scrollTop = 0;
}

els.tablist.addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab]');
  if (t) setTab(t.dataset.tab);
});
els.tablist.addEventListener('keydown', (e) => {
  const i = TABS.indexOf(S.tab);
  const j = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
  if (j === undefined) return;
  e.preventDefault();
  setTab(TABS[j]);
  els.tabs[j].focus();
});

els.list.addEventListener('click', (e) => {
  if (e.target.closest('[data-more]')) {
    const before = S.shown;
    S.shown += PAGE;
    renderList();
    els.list.querySelectorAll('.row')[before]?.focus({ preventScroll: true });
    return;
  }
  const row = e.target.closest('.row');
  if (row) select(row.dataset.key, { from: 'list' });
});
els.list.addEventListener('mouseover', (e) => {
  const row = e.target.closest('.row');
  if (row) hover(row.dataset.key, 'list');
});
els.list.addEventListener('mouseleave', () => hover(null));
els.list.addEventListener('focusin', (e) => {
  const row = e.target.closest('.row');
  if (row) hover(row.dataset.key, 'list');
});
els.list.addEventListener('focusout', (e) => { if (!els.list.contains(e.relatedTarget)) hover(null); });

const onListFilter = debounce(() => {
  S.filterText = els.listFilter.value;
  S.shown = PAGE;
  renderList();
}, 150);
els.listFilter.addEventListener('input', onListFilter);

// ------------------------------------------------------------------ selection and detail

const smooth = () => (reduceMotion.matches ? 'auto' : 'smooth');
/** What scrolls the side panel: the page itself on narrow screens. */
const scroller = () => (mobile.matches ? document.scrollingElement : els.side);

function showDetail(on) {
  if (els.detail.hidden === !on) return;
  if (on) S.listScroll = scroller().scrollTop;
  els.listView.hidden = on;
  els.detail.hidden = !on;
  if (!on) scroller().scrollTop = S.listScroll;
}

function rememberTitle(key, t) {
  if (!t) return;
  S.titles.delete(key);
  S.titles.set(key, t);
  if (S.titles.size > 50) S.titles.delete(S.titles.keys().next().value);
}

function titleOf(key) {
  const t = S.titles.get(key);
  if (t) return t;
  const id = Number(key.slice(1));
  if (key[0] === 'z') { const z = S.zoneById.get(id); return z ? zoneName(z) : T('Квадрат 400 м'); }
  if (key[0] === 'd') return S.districtByIndex.get(id)?.name ?? T('Район');
  if (key[0] === 's') return S.stopByGroup.get(id)?.name ?? T('Зупинка');
  return key[0] === 'a' ? T('Адреса') : T('Точка на карті');
}

function syncBack() {
  const prev = S.back.at(-1);
  const t = prev ? `← ${titleOf(prev)}` : T('← До списку');
  els.backBtn.textContent = t;
  els.backBtn.title = prev ? T('Назад: {title}', { title: titleOf(prev) }) : T('Назад до списку');
}

/**
 * Opens the detail card of a zone (z), district (d), stop (s), address (a) or map point (p).
 * `from`: list, map, chip (a link inside a card, remembered for «back»), back, search, url.
 */
function select(key, { from } = {}) {
  if (!S.meta?.ready || !S.filters) { S.pendingSel = key; return; }
  if (key === S.sel && !els.detail.hidden && from === 'map') return;
  if (from === 'chip') {
    if (S.sel && S.sel !== key) {
      S.back.push(S.sel);
      if (S.back.length > 20) S.back.shift();
    }
  } else if (from !== 'back') S.back = [];
  if (key !== S.sel) S.zonePick = null;
  S.sel = key;
  closeSearch();
  hover(null);
  syncBack();
  showDetail(true);
  syncUrl();
  renderDetail({ from, fit: true });
  if (!mobile.matches) els.side.scrollTop = 0;
  else if (from !== 'map' && from !== 'url') els.detail.scrollIntoView({ block: 'start', behavior: smooth() });
}

function closeDetail() {
  if (!S.sel && els.detail.hidden) return;
  const old = S.sel;
  const hadFocus = els.detail.contains(document.activeElement);
  S.sel = null;
  S.back = [];
  S.zonePick = null;
  S.dSeq++;
  S.pSeq++;
  S.dCtl?.abort();
  S.pCtl?.abort();
  setBusy('detail');
  setBusy('point');
  clearRoute();
  markG.clearLayers();
  ptsG.clearLayers();
  zoneCtx = null;
  els.detailBody.innerHTML = '';
  els.detailBody.classList.remove('stale');
  els.detailBody.removeAttribute('aria-busy');
  showDetail(false);
  syncUrl();
  if (hadFocus) {
    const row = old ? els.list.querySelector(`.row[data-key="${old}"]`) : null;
    (row ?? els.tabs.find((t) => t.dataset.tab === S.tab))?.focus({ preventScroll: true });
  }
}

els.backBtn.addEventListener('click', () => {
  const prev = S.back.pop();
  if (prev) select(prev, { from: 'back' }); else closeDetail();
});
els.mapBtn.addEventListener('click', () => els.map.closest('.map-wrap').scrollIntoView({ block: 'start', behavior: smooth() }));

/** Fetches and renders the card of `S.sel`; `from: 'refresh'` keeps the old card (dimmed) until the new one is ready. */
async function renderDetail({ from, fit }) {
  const key = S.sel;
  if (!key) return;
  const seq = ++S.dSeq;
  S.pSeq++;
  S.dCtl?.abort();
  S.pCtl?.abort();
  setBusy('point');
  const ctl = new AbortController();
  S.dCtl = ctl;
  const body = els.detailBody;
  const refresh = from === 'refresh';
  let focusSel = null;
  if (refresh) {
    const a = document.activeElement;
    if (a && body.contains(a)) {
      focusSel = a.dataset.sample != null ? `[data-sample="${a.dataset.sample}"]`
        : a.dataset.z != null ? `[data-z="${a.dataset.z}"]`
          : a.dataset.act ? `[data-act="${a.dataset.act}"]` : 'h2';
    }
    body.classList.add('stale');
  } else {
    clearRoute();
    markG.clearLayers();
    ptsG.clearLayers();
    zoneCtx = null;
    body.innerHTML = `<h2 tabindex="-1">${esc(titleOf(key))}</h2>`
      + '<div class="dskel" aria-hidden="true"><i></i><i style="width:82%"></i><i style="width:64%"></i><i style="width:74%"></i></div>';
  }
  body.setAttribute('aria-busy', 'true');
  if (key[0] !== 'd') setBusy('detail', T('Шукаю маршрут…'));
  let card;
  try {
    card = await CARDS[key[0]](key, ctl.signal);
  } catch (err) {
    if (err.name === 'AbortError' || seq !== S.dSeq) return;
    card = {
      html: `<h2 tabindex="-1">${esc(titleOf(key))}</h2><div class="note err">${esc(err.message)}</div>`,
      after: () => { clearRoute(); markG.clearLayers(); ptsG.clearLayers(); },
    };
  } finally {
    if (seq === S.dSeq) {
      setBusy('detail');
      body.removeAttribute('aria-busy');
      body.classList.remove('stale');
    }
  }
  if (seq !== S.dSeq) return;
  body.innerHTML = card.html;
  rememberTitle(key, card.title);
  card.after?.({ fit: fit && !refresh, from });
  if (focusSel) body.querySelector(focusSel)?.focus({ preventScroll: true });
  else if (!refresh && ['list', 'chip', 'search', 'back'].includes(from)) body.querySelector('h2')?.focus({ preventScroll: true });
}

/** Route request; server and network failures come back as `{ failed }` so a card can still show its other parts. */
async function routeFetch(params, signal) {
  try {
    const r = await api(`/api/route?${new URLSearchParams(params)}&${qs()}`, { signal });
    if (r.origin?.kind === 'point') r.origin.label = r.origin.street ? T('Точка на карті біля вулиці {street}', { street: r.origin.street }) : T('Точка на карті');
    return r;
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return { failed: err };
  }
}

function routeBlock(r) {
  if (!r) return `<div class="note">${T('Немає адрес для розрахунку маршруту.')}</div>`;
  if (r.failed) return `<div class="note err">${esc(r.failed.message)}</div>`;
  return routeHtml(r, routeCtx());
}

/** Three key numbers of a zone or district (only when some addresses fit). */
function factsHtml(a) {
  if (!a || !(a.ok > 0)) return '';
  const lo = a.minMinutes; const hi = a.maxMinutes;
  const range = lo != null && hi != null && lo !== hi ? `<small>${T('від {lo} до {hi}', { lo, hi: F.minTxt(hi) })}</small>` : '';
  return '<dl class="facts">'
    + `<div><dt>${T('Типовий час')}</dt><dd>${F.minTxt(Math.round(a.medMinutes))}${range}</dd></div>`
    + `<div><dt>${T('Встигають')}</dt><dd>${F.pct(a.share)}<small>${T('{ok} з {points} {addr}', { ok: a.ok, points: a.points, addr: F.addrWord(a.points) })}</small></dd></div>`
    + `<div><dt>${T('Пересадки')}</dt><dd>${trRange(a.medTransfers)}<small>${T('типово')}</small></dd></div></dl>`;
}

/** Link to a zone card with its median time on the ramp colour. */
function zoneChip(id, label) {
  if (id == null) return '';
  const z = S.zoneById.get(id);
  let dot;
  if (z) {
    const bg = F.rampColor(z.medMinutes, maxNow());
    dot = `<i style="background:${bg};color:${F.inkOn(bg)}">${Math.round(z.medMinutes)}</i>`;
  } else dot = '<i class="none">—</i>';
  const aria = z ? T('{label}, типово {min}', { label, min: F.minTxt(Math.round(z.medMinutes)) }) : T('{label}, жодна адреса не встигає', { label });
  return `<button type="button" class="zchip" data-z="${id}" aria-label="${esc(aria)}">${dot}${esc(label)}</button>`;
}

function zoneAt(lat, lon) {
  for (const [id, lay] of S.cellLayers) if (lay.getBounds().contains([lat, lon])) return id;
  return null;
}

const pscTxt = (p) => (p ? String(p).replace(/^(\d{3})(\d{2})$/, `$1${NBSP}$2`) : '');
function addrSub(o, extra) {
  const parts = [];
  if (extra) parts.push(esc(extra));
  if (o.psc) parts.push(pscTxt(o.psc));
  if (o.district) {
    if (o.part && o.part !== o.district) parts.push(esc(o.part));
    parts.push(esc(o.district));
  } else parts.push(T('поза межами Праги'));
  return `<div class="sub">${parts.join(' · ')}</div>`;
}

// zone card

/** The zone whose checked addresses are on the map: `points` = sample → point. */
let zoneCtx = null;
const rtTitle = (p, isRep) => `${T('Маршрут від {label}', { label: esc(p.label) })}${isRep ? ` <small>· ${T('типова адреса квадрата')}</small>` : ''}`;
const ptRank = (p) => (p.ok ? 0 : p.error ? 2 : 1);

function ptHtml(p, pick) {
  let r;
  if (p.ok) {
    const how = p.walkOnly ? `<span class="ln walk">${T('пішки')}</span> ` : p.line ? `${badge(p.line, lineOf(p.line))} ` : '';
    r = `${how}<b>${F.minTxt(p.minutes)}</b><small>${p.walkOnly ? T('без транспорту') : F.trTxt(p.transfers)}</small>`;
  } else r = `<span class="bad">${p.error ? T('помилка') : T('не встигає')}</span>`;
  return `<li><button type="button" data-sample="${p.sample}" aria-pressed="${p.sample === pick}">`
    + `<span>${esc(p.label)}${p.stop ? `<small>${T('з {name}', { name: esc(p.stop) })}</small>` : ''}</span><span class="r">${r}</span></button></li>`;
}

async function zoneCard(key, signal) {
  const id = Number(key.slice(1));
  const known = S.zonePick ?? S.zoneById.get(id)?.rep ?? null;
  const early = known != null && known >= 0 ? routeFetch({ sample: known }, signal) : null;
  early?.catch(() => {});
  const zd = await api(`/api/zone?id=${id}&${qs()}`, { signal });
  const pts = zd.points ?? [];
  const pmap = new Map(pts.map((p) => [p.sample, p]));
  let pick = known != null && pmap.has(known) ? known : null;
  if (pick == null) pick = zd.rep >= 0 ? zd.rep : pts.find((p) => !p.error)?.sample ?? null;
  let r = null;
  if (pick != null) r = pick === known ? await early : await routeFetch({ sample: pick }, signal);

  const title = zd.part ?? zd.districts?.[0] ?? T('Квадрат 400 м');
  const cs = S.meta.cellSize ?? 400;
  const sub = [T('Квадрат {size}', { size: `${cs}${NBSP}×${NBSP}${cs}${NBSP}${T('м')}` }), ...(zd.districts ?? []).filter((d) => d !== zd.part).map(esc)].join(' · ');
  const st = zd.streets ?? [];
  const streets = st.length
    ? `<p class="streets">${T('Вулиці: {list}', { list: esc(st.slice(0, 8).join(', ')) })}${st.length > 8 ? ` ${T('та ще {n}', { n: st.length - 8 })}` : ''}</p>` : '';
  const a = zd.aggregate;
  let notes;
  if (!a) {
    const [s, w, n, e] = zd.bounds;
    const c = `${((s + n) / 2).toFixed(5)},${((w + e) / 2).toFixed(5)}`;
    notes = zd.flags & 2
      ? `<div class="note warn">${T('У квадраті є адреси, але в даних OpenStreetMap поруч немає пішохідних шляхів — час не розраховано.')}</div>`
      : `<div class="note">${T('У цьому квадраті немає адрес.')}</div>`;
    notes += `<p><button type="button" class="btn" data-act="center" data-c="${c}">${T('Розрахувати від центру квадрата')}</button></p>`;
  } else {
    const f = S.filters;
    notes = a.ok === 0 && a.errors < a.points
      ? `<div class="note warn">${T('Жодна з {points} {addr} не встигає в межах фільтрів (до {limit}, {transfers}).', { points: a.points, addr: F.addrWord(a.points), limit: F.minTxt(f.max), transfers: F.upToTr(f.tr) })}</div>`
      : factsHtml(a);
    if (a.errors) notes += `<div class="note err">${T('Для {n} {addr} маршрут не вдалося розрахувати.', { n: a.errors, addr: F.addrWord(a.errors) })}</div>`;
  }
  const pp = pick != null ? pmap.get(pick) : null;
  const route = `<h3 id="rtH" tabindex="-1"${pp ? '' : ' hidden'}>${pp ? rtTitle(pp, pick === zd.rep) : ''}</h3>`
    + `<div id="rt"${pp ? '' : ' hidden'}>${pp ? routeBlock(r) : ''}</div>`;
  const sorted = [...pts].sort((x, y) => ptRank(x) - ptRank(y) || (x.minutes ?? 1e9) - (y.minutes ?? 1e9) || x.label.localeCompare(y.label, 'cs'));
  const list = pts.length
    ? `<h3>${T('Перевірені адреси · {n} <small>— натисніть, щоб побачити маршрут</small>', { n: pts.length })}</h3><ul class="pts">${sorted.map((p) => ptHtml(p, pick)).join('')}</ul>`
    : '';
  const ctx = { key, id, rep: zd.rep, points: pmap };
  return {
    title,
    html: `<h2 tabindex="-1">${esc(title)}</h2><div class="sub">${sub}</div>${streets}${notes}${route}${list}`,
    after: ({ fit, from }) => {
      zoneCtx = ctx;
      markG.clearLayers();
      ptsG.clearLayers();
      const [s, w, n, e] = zd.bounds;
      const rect = L.rectangle([[s, w], [n, e]], { renderer: routeR, interactive: false, fill: false, color: INK, weight: 3, opacity: 1 });
      markG.addLayer(rect);
      const max = maxNow();
      for (const p of pts) {
        const m = L.circleMarker([p.lat, p.lon], {
          renderer: vecR, radius: 5, color: '#fff', weight: 1.5, opacity: 1, fillOpacity: 1,
          fillColor: p.ok ? F.rampColor(p.minutes, max) : p.error ? '#b42318' : GREY,
        });
        m._sample = p.sample;
        ptsG.addLayer(m);
      }
      restack();
      if (r && !r.failed) drawRoute(r, { fit, from, extra: rect.getBounds() });
      else {
        clearRoute();
        if (fit) fitTo(rect.getBounds(), from);
      }
    },
  };
}

ptsG.bindTooltip((lay) => {
  const p = zoneCtx?.points.get(lay._sample);
  if (!p) return '';
  const body = p.ok ? `${F.minTxt(p.minutes)} · ${p.walkOnly ? T('пішки') : F.trTxt(p.transfers)}`
    : `<span class="tt-s">${p.error ? T('помилка розрахунку') : T('не встигає')}</span>`;
  return `<b>${esc(p.label)}</b><br>${body}`;
}, tipOpts);
ptsG.on('click', (e) => { if (!S.pointMode) loadPoint(e.layer._sample, 'map'); });

/** Shows the route from another checked address of the open zone. */
async function loadPoint(sample, from) {
  const ctx = zoneCtx;
  if (!ctx || S.sel !== ctx.key || !ctx.points.has(sample)) return;
  const btns = [...els.detailBody.querySelectorAll('.pts [data-sample]')];
  const rtH = $('rtH'); const rt = $('rt');
  if (!rtH || !rt) return;
  const again = btns.find((b) => Number(b.dataset.sample) === sample)?.getAttribute('aria-pressed') === 'true';
  if (!again) {
    S.zonePick = sample;
    for (const b of btns) b.setAttribute('aria-pressed', String(Number(b.dataset.sample) === sample));
    rtH.innerHTML = rtTitle(ctx.points.get(sample), sample === ctx.rep);
    rtH.hidden = false;
    rt.hidden = false;
  }
  if (from === 'list') {
    rtH.scrollIntoView({ block: 'start', behavior: smooth() });
    rtH.focus({ preventScroll: true });
  } else if (!mobile.matches) rtH.scrollIntoView({ block: 'nearest', behavior: smooth() });
  if (again) return;
  const seq = ++S.pSeq;
  S.pCtl?.abort();
  const ctl = new AbortController();
  S.pCtl = ctl;
  rt.classList.add('stale');
  setBusy('point', T('Шукаю маршрут…'));
  const r = await routeFetch({ sample }, ctl.signal).catch(() => null);
  if (seq !== S.pSeq) return;
  setBusy('point');
  rt.innerHTML = routeBlock(r);
  rt.classList.remove('stale');
  if (r && !r.failed) drawRoute(r, { fit: true, from: 'point' }); else clearRoute();
}

// district, stop, address and point cards

function districtCard(key) {
  if (!S.data) throw new Error(T('Немає результатів для поточних фільтрів.'));
  const d = S.districtByIndex.get(Number(key.slice(1)));
  if (!d) throw new Error(T('Район не знайдено.'));
  const q = S.data.query;
  const sub = [d.obvod && d.obvod !== d.name ? T('округ {name}', { name: esc(d.obvod) }) : '', d.zoneCount ? T('{fits} {zones}', { fits: fitsVerb(d.zoneCount), zones: F.zonesTxt(d.zoneCount) }) : '']
    .filter(Boolean).join(' · ');
  const facts = d.ok > 0 ? factsHtml(d)
    : `<div class="note warn">${esc(reasonText(d.reason, q, S.meta.method) || T('Жодна адреса району не встигає в межах фільтрів.'))}</div>`;
  const tops = d.ok > 0 && d.stops?.length
    ? `<h3>${T('Звідки найчастіше їдуть')}</h3><ul class="tops">${d.stops.map((s) => `<li>${topStopHtml(s)}`
      + `<span class="n">${s.n}${NBSP}${Tn(s.n, 'адреса|адреси|адрес')}</span></li>`).join('')}</ul>`
    : '';
  const ids = d.zones ?? [];
  const chips = ids.map((id) => {
    const z = S.zoneById.get(id);
    return zoneChip(id, z?.streets?.length ? z.streets.slice(0, 2).join(', ') : z ? zoneName(z) : T('Квадрат 400 м'));
  });
  const zones = d.zoneCount
    ? `<h3>${T('Зони, що встигають · {n}', { n: d.zoneCount })}</h3><div class="chips">${chips.join('')}</div>`
      + (d.zoneCount > ids.length ? `<p class="muted">${T('Показано {n} найкращих з {total}. Решта — у вкладці «Зони».', { n: ids.length, total: d.zoneCount })}</p>` : '')
    : '';
  return {
    title: d.name,
    html: `<h2 tabindex="-1">${esc(d.name)}</h2>${sub ? `<div class="sub">${sub}</div>` : ''}${facts}${tops}${zones}`,
    after: ({ fit, from }) => {
      clearRoute();
      markG.clearLayers();
      ptsG.clearLayers();
      const o = outlineOf(key, { color: INK, weight: 3, opacity: 1 });
      if (!o) return;
      markG.addLayer(o);
      if (fit) fitTo(o.getBounds(), from);
    },
  };
}

async function stopCard(key, signal) {
  const r = await routeFetch({ group: Number(key.slice(1)) }, signal);
  if (r.failed) throw r.failed;
  const o = r.origin;
  const sub = o.district ? T('Зупинка · {district}', { district: esc(o.district) }) : T('Зупинка поза межами Праги');
  const lines = o.lines?.length ? `<div class="rh-lines">${badges(o.lines, lineOf)}</div>` : '';
  return {
    title: o.label,
    html: `<h2 tabindex="-1">${esc(o.label)}</h2><div class="sub">${sub}</div>${lines}<h3>${T('Маршрут від зупинки')}</h3>${routeBlock(r)}`,
    after: ({ fit, from }) => { markG.clearLayers(); ptsG.clearLayers(); drawRoute(r, { fit, from }); },
  };
}

function nearHtml(o) {
  const zid = o.lat != null ? zoneAt(o.lat, o.lon) : null;
  if (zid == null) return '';
  const cs = S.meta.cellSize ?? 400;
  const size = `${cs}${NBSP}${T('м')}`;
  const what = o.kind === 'address' ? T('Квадрат {size}, де розташована адреса', { size }) : T('Квадрат {size}, де розташована точка', { size });
  return `<h3>${T('Поруч')}</h3><div class="chips">${zoneChip(zid, what)}</div>`;
}

async function addressCard(key, signal) {
  const r = await routeFetch({ adm: Number(key.slice(1)) }, signal);
  if (r.failed) {
    const o = r.failed.body?.origin;
    if (!o?.label) throw r.failed;
    return {
      title: o.label,
      html: `<h2 tabindex="-1">${esc(o.label)}</h2>${addrSub(o)}<div class="note err">${esc(r.failed.message)}</div>`,
      after: ({ fit, from }) => { markG.clearLayers(); ptsG.clearLayers(); drawPins(o, { fit, from }); },
    };
  }
  const o = r.origin;
  return {
    title: o.label,
    html: `<h2 tabindex="-1">${esc(o.label)}</h2>${addrSub(o)}<h3>${T('Маршрут')}</h3>${routeBlock(r)}${nearHtml(o)}`,
    after: ({ fit, from }) => { markG.clearLayers(); ptsG.clearLayers(); drawRoute(r, { fit, from }); },
  };
}

async function pointCard(key, signal) {
  const [lat, lon] = key.slice(1).split(',').map(Number);
  const r = await routeFetch({ lat, lon }, signal);
  if (r.failed) {
    return {
      title: T('Точка на карті'),
      html: `<h2 tabindex="-1">${T('Точка на карті')}</h2><div class="sub">${lat.toFixed(5)}, ${lon.toFixed(5)}</div>`
        + `<div class="note err">${esc(r.failed.message)}</div>`,
      after: ({ fit, from }) => { markG.clearLayers(); ptsG.clearLayers(); drawPins({ picked: { lat, lon } }, { fit, from }); },
    };
  }
  const o = r.origin;
  const sub = o.kind === 'address' ? addrSub(o, T('найближчий будинок до вибраної точки'))
    : `<div class="sub">${o.district ? esc(o.district) : T('поза межами Праги')}</div>`;
  const note = o.kind === 'point'
    ? `<div class="note">${T('Будинку з адресою в радіусі {r} немає — маршрут від найближчої вулиці{dist}.', {
        r: `60${NBSP}${T('м')}`, dist: o.snapDistance != null ? ` (${T('{d} від точки', { d: F.meters(o.snapDistance) })})` : '',
      })}</div>`
    : '';
  return {
    title: o.label,
    html: `<h2 tabindex="-1">${esc(o.label)}</h2>${sub}${note}<h3>${T('Маршрут')}</h3>${routeBlock(r)}${nearHtml(o)}`,
    after: ({ fit, from }) => { markG.clearLayers(); ptsG.clearLayers(); drawRoute(r, { fit, from }); },
  };
}

const CARDS = { z: zoneCard, d: districtCard, s: stopCard, a: addressCard, p: pointCard };

// route drawing (SVG pane): walks fade in, rides draw themselves in order

let routeToken = 0;
let routeFinish = null;

const pin = (cls, ll) => L.marker(ll, { icon: L.divIcon({ className: cls, iconSize: null }), interactive: false, keyboard: false });
function pinsOf(o) {
  const out = [];
  if (o?.lat != null) out.push(pin('home-pin', [o.lat, o.lon]));
  if (o?.picked) out.push(pin('pick-pin', [o.picked.lat, o.picked.lon]));
  return out;
}

function fitTo(b, from) {
  if (!b?.isValid()) return;
  if ((from === 'map' || from === 'point') && map.getBounds().contains(b)) return;
  fitClear(b, !reduceMotion.matches);
}

function withClinic(b) {
  const c = S.meta?.clinic;
  if (c?.lat != null) b.extend([c.lat, c.lon]);
  return b;
}

function clearRoute() {
  routeToken++;
  routeG.clearLayers();
  if (routeFinish) {
    map.off('movestart zoomstart', routeFinish);
    routeFinish = null;
  }
}

/** Origin markers only (no journey to draw). */
function drawPins(o, { fit, from } = {}) {
  clearRoute();
  const pins = pinsOf(o);
  for (const p of pins) routeG.addLayer(p);
  if (fit && pins.length) fitTo(withClinic(L.latLngBounds(pins.map((p) => p.getLatLng()))), from);
}

function drawRoute(r, { fit, from, extra } = {}) {
  const j = r.main ?? r.closest;
  if (!j) { drawPins(r.origin, { fit, from }); return; }
  clearRoute();
  const token = routeToken;
  const base = { renderer: routeR, interactive: false, lineCap: 'round', lineJoin: 'round' };
  const shapes = (j.shapes ?? []).filter((sh) => sh.coords?.length > 1);
  const fades = [];
  for (const sh of shapes) {
    if (sh.type !== 'walk') continue;
    const l = L.polyline(sh.coords, { ...base, color: INK, weight: 4, opacity: 0.9, dashArray: '0.1 7', className: 'route-fade' });
    routeG.addLayer(l);
    fades.push(l);
  }
  const rides = shapes.filter((sh) => sh.type === 'ride');
  const casings = rides.map((sh) => L.polyline(sh.coords, { ...base, color: INK, weight: 8, opacity: 0.85, className: 'route-draw' }));
  const lines = rides.map((sh) => L.polyline(sh.coords, {
    ...base, color: F.hex6(sh.color) ?? F.MODE_COLORS[sh.mode] ?? INK, weight: 5, opacity: 1, className: 'route-draw',
  }));
  for (const l of [...casings, ...lines]) routeG.addLayer(l);
  const pins = pinsOf(r.origin);
  for (const p of pins) routeG.addLayer(p);
  const pairs = casings.map((c, i) => [c, lines[i]]);
  const animate = !reduceMotion.matches;
  if (animate) for (const l of [...casings, ...lines]) { const el = l.getElement(); if (el) el.style.opacity = '0'; }

  const b = withClinic(L.latLngBounds([]));
  for (const l of [...fades, ...casings]) b.extend(l.getBounds());
  for (const p of pins) b.extend(p.getLatLng());
  if (extra) b.extend(extra);
  let started = false;
  const go = () => {
    if (started || token !== routeToken) return;
    started = true;
    play(pairs, fades);
  };
  if (fit && b.isValid() && !((from === 'map' || from === 'point') && map.getBounds().contains(b))) {
    map.once('moveend', go);
    fitClear(b, animate);
    setTimeout(go, 900);
  } else requestAnimationFrame(go);
}

function play(pairs, fades) {
  for (const l of fades) l.getElement()?.classList.add('on');
  const paths = pairs.flatMap((pair, i) => pair.map((l) => [l.getElement(), i])).filter(([el]) => el);
  if (reduceMotion.matches) {
    for (const [el] of paths) el.style.opacity = '';
    return;
  }
  const clean = (el) => {
    el.style.transition = '';
    el.style.transitionDelay = '';
    el.style.strokeDasharray = '';
    el.style.strokeDashoffset = '';
    el.style.removeProperty('--dur');
    el.style.opacity = '';
  };
  const lens = paths.map(([el]) => el.getTotalLength?.() ?? 0);
  paths.forEach(([el], k) => {
    el.style.transition = 'none';
    el.style.strokeDasharray = `${lens[k]} ${lens[k] + 20}`;
    el.style.strokeDashoffset = `${lens[k] + 10}`;
    el.style.opacity = '';
  });
  paths[0]?.[0].getBoundingClientRect();
  paths.forEach(([el, i], k) => {
    el.style.transition = '';
    el.style.setProperty('--dur', `${Math.min(1.1, 0.45 + lens[k] / 1600).toFixed(2)}s`);
    el.style.transitionDelay = `${i * 350}ms`;
    el.style.strokeDashoffset = '0';
    const done = (e) => {
      if (e.propertyName !== 'stroke-dashoffset') return;
      el.removeEventListener('transitionend', done);
      clean(el);
    };
    el.addEventListener('transitionend', done);
  });
  if (!paths.length) return;
  const finish = () => {
    for (const [el] of paths) clean(el);
    map.off('movestart zoomstart', finish);
    if (routeFinish === finish) routeFinish = null;
  };
  routeFinish = finish;
  map.on('movestart zoomstart', finish);
}

// ------------------------------------------------------------------ search (addresses and stops)

const isoOf = (v) => { const s = typeof v === 'number' ? F.intIso(v) : String(v ?? ''); return F.validIso(s) ? s : null; };
const upd = () => S.update ?? S.meta?.update ?? {};
/** The last import failed after the last success. */
const failedLast = (u) => !!u.lastError?.at && (!u.lastSuccess || u.lastError.at > u.lastSuccess);
let searchErr = null;

async function runSearch({ pickFirst = false } = {}) {
  S.sCtl?.abort();
  const raw = els.q.value;
  const v = raw.trim();
  if (v.length < 2) {
    S.sCtl = null;
    S.sResults = [];
    S.sQuery = '';
    searchErr = null;
    closeSearch();
    return;
  }
  const ctl = new AbortController();
  S.sCtl = ctl;
  let res = [];
  let err = null;
  try {
    res = await api(`/api/search?q=${encodeURIComponent(v)}&limit=10`, { signal: ctl.signal });
  } catch (e) {
    if (e.name === 'AbortError') return;
    err = e;
  }
  if (S.sCtl !== ctl) return;
  S.sCtl = null;
  S.sResults = Array.isArray(res) ? res : [];
  S.sQuery = raw;
  S.sIdx = -1;
  searchErr = err;
  if (pickFirst && S.sResults.length && els.q.value === raw) pickSearch(0);
  else if (document.activeElement === els.q) renderSearch(err);
}

function renderSearch(err) {
  const r = S.sResults;
  els.qList.innerHTML = err || !r.length
    ? `<li class="empty" role="option" aria-disabled="true">${esc(err ? err.message
      : T('Нічого не знайдено. Спробуйте вулицю з номером будинку, напр. «Vinohradská 12», або назву зупинки.'))}</li>`
    : r.map((it, i) => `<li role="option" id="qo${i}" data-i="${i}" aria-selected="false">`
      + `<span class="k">${it.kind === 'stop' ? T('зупинка') : T('адреса')}</span>`
      + `<span><span class="l">${esc(it.label)}</span>${it.sub ? `<span class="s">${esc(it.sub)}</span>` : ''}</span></li>`).join('');
  els.qList.hidden = false;
  els.q.setAttribute('aria-expanded', 'true');
  syncActive();
}

function syncActive() {
  let act = null;
  for (const li of els.qList.querySelectorAll('[data-i]')) {
    const on = Number(li.dataset.i) === S.sIdx;
    li.setAttribute('aria-selected', String(on));
    if (on) act = li;
  }
  if (act) {
    els.q.setAttribute('aria-activedescendant', act.id);
    act.scrollIntoView({ block: 'nearest' });
  } else els.q.removeAttribute('aria-activedescendant');
}

function closeSearch() {
  els.qList.hidden = true;
  els.q.setAttribute('aria-expanded', 'false');
  els.q.removeAttribute('aria-activedescendant');
  S.sIdx = -1;
}

const searchSoon = debounce(() => runSearch(), 180);

function resetSearch() {
  searchSoon.cancel();
  S.sCtl?.abort();
  S.sCtl = null;
  els.q.value = '';
  S.sQuery = '';
  S.sResults = [];
  searchErr = null;
  closeSearch();
}

function pickSearch(i) {
  const it = S.sResults[i];
  if (!it) return;
  const key = it.kind === 'stop' ? `s${it.group}` : `a${it.adm}`;
  rememberTitle(key, it.label);
  resetSearch();
  select(key, { from: 'search' });
}

els.q.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const cur = S.sQuery === els.q.value && S.sResults.length > 0;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!cur) return;
    e.preventDefault();
    if (els.qList.hidden) renderSearch();
    const n = S.sResults.length;
    S.sIdx = e.key === 'ArrowDown' ? (S.sIdx + 1) % n : S.sIdx <= 0 ? n - 1 : S.sIdx - 1;
    syncActive();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (cur) pickSearch(Math.max(S.sIdx, 0));
    else {
      searchSoon.cancel();
      runSearch({ pickFirst: true });
    }
  } else if (e.key === 'Escape') {
    if (!els.qList.hidden) closeSearch();
    else if (els.q.value) resetSearch();
    else return;
    e.preventDefault();
  }
});
els.q.addEventListener('input', () => {
  S.sIdx = -1;
  syncActive();
  searchSoon();
});
els.q.addEventListener('blur', closeSearch);
els.q.addEventListener('focus', () => {
  if (S.sQuery === els.q.value && els.q.value.trim().length >= 2) renderSearch(searchErr);
});
els.qList.addEventListener('mousedown', (e) => e.preventDefault());
els.qList.addEventListener('click', (e) => {
  const li = e.target.closest('[data-i]');
  if (li) pickSearch(Number(li.dataset.i));
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.target.closest?.('#filters, dialog')) return;
  if (S.pointMode) setPointMode(false);
  else if (S.sel) closeDetail();
  else return;
  e.preventDefault();
});

// ------------------------------------------------------------------ any point on the map

function setPointMode(on) {
  if (S.pointMode === on) return;
  S.pointMode = on;
  els.pointBtn.setAttribute('aria-pressed', String(on));
  document.body.classList.toggle('picking', on);
  hover(null);
  if (on) toast(T('Натисніть на карті місце, звідки рахувати маршрут. Щоб скасувати — натисніть кнопку ще раз.'));
}

function pickPoint(ll) {
  setPointMode(false);
  if (!S.meta?.ready || !S.filters) {
    toast(T('Дані ще не завантажено — спробуйте за хвилину.'));
    return;
  }
  const w = ll.wrap();
  select(`p${w.lat.toFixed(5)},${w.lng.toFixed(5)}`, { from: 'map' });
}

els.pointBtn.addEventListener('click', () => setPointMode(!S.pointMode));
map.on('click', (e) => { if (S.pointMode) pickPoint(e.latlng); });
map.on('contextmenu', (e) => pickPoint(e.latlng));

// ------------------------------------------------------------------ actions inside notices, cards and dialogs

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-act]');
  if (!b || b.disabled) return;
  const act = b.dataset.act;
  if (act === 'update') startUpdate();
  else if (act === 'default-date') { if (S.meta?.defaults && S.filters) setFilters({ date: S.meta.defaults.date }); }
  else if (act === 'retry') retryQuery();
  else if (act === 'reload') loadAll();
  else if (act === 'center') select(`p${b.dataset.c}`, { from: 'chip' });
});

async function retryQuery() {
  hideNotice('query');
  if (await runQuery() !== 'ok') return;
  loadLines();
  if (S.sel) renderDetail({ from: 'refresh', fit: false });
}

els.detailBody.addEventListener('click', (e) => {
  const z = e.target.closest('[data-z]');
  if (z) { select(`z${z.dataset.z}`, { from: 'chip' }); return; }
  const p = e.target.closest('[data-sample]');
  if (p) loadPoint(Number(p.dataset.sample), 'list');
});
const detailHover = (e) => {
  const z = e.target.closest?.('[data-z]');
  hover(z ? `z${z.dataset.z}` : null, 'detail');
};
els.detailBody.addEventListener('mouseover', detailHover);
els.detailBody.addEventListener('focusin', detailHover);
els.detailBody.addEventListener('mouseleave', () => hover(null));
els.detailBody.addEventListener('focusout', (e) => { if (!els.detailBody.contains(e.relatedTarget)) hover(null); });

let updating = false;
async function startUpdate() {
  if (updating) return;
  updating = true;
  try {
    const r = await api('/api/update', { method: 'POST', headers: { 'x-malo': '1' } });
    S.update = r.update;
    if (S.meta) S.meta.update = r.update;
    toast(T('Оновлення запущено. Карта перерахується сама, щойно нові дані будуть готові.'));
  } catch (err) {
    toast(err.message);
    if (err.body?.running) S.update = { ...upd(), running: true };
  } finally {
    updating = false;
  }
  renderPill();
  if (S.meta && !S.meta.ready) renderNotReady();
  renderHelpData();
  schedulePoll(1500);
}

// ------------------------------------------------------------------ help and data dialog

function openHelp(anchor) {
  const dh = helpDataHtml();
  els.helpBody.innerHTML = helpHtml(dh);
  $('hData').dataset.sig = dh;
  if (!els.help.open) els.help.showModal();
  if (anchor) $(anchor)?.scrollIntoView({ block: 'start' });
  else els.help.scrollTop = 0;
}
els.helpBtn.addEventListener('click', () => openHelp());
els.dataInfo.addEventListener('click', () => openHelp('h-data'));
for (const d of [els.help, els.textDlg]) {
  d.addEventListener('click', (e) => {
    if (e.target !== d) return;
    const r = d.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
  });
}

function helpHtml(dh) {
  const m = S.meta ?? {};
  const me = m.method ?? {};
  const c = m.clinic ?? {};
  const mn = F.minTxt;
  const buf = Math.round((m.boardingBufferSeconds ?? 120) / 60);
  const kmh = F.nf(Math.round((me.walkSpeedMps ?? 1.25) * 36) / 10);
  const cs = m.cellSize ?? 400;
  const spc = me.samplesPerCell ?? 5;
  const lim = S.filters?.max ?? m.defaults?.maxMinutes ?? 60;
  const ext = (href, t) => `<a href="${href}" target="_blank" rel="noopener">${t}</a>`;
  const li = (x) => `<li>${x}</li>`;
  const m2 = `${cs}${NBSP}×${NBSP}${cs}${NBSP}${T('м')}`;
  return `<h3>${T('Що показує карта')}</h3>`
    + `<p>${T('Скільки триває дорога громадським транспортом PID від дому до {clinic}{address}, якщо треба бути там до вибраного часу у вибраний день.', {
      clinic: `<b>${esc(c.name ?? 'MALO CLINIC')}</b>`, address: c.address ? ` (${esc(c.address)})` : '',
    })}</p>`
    + `<p>${T('Колір — типовий (медіанний) час: зелений — швидко, червоний — довго. Сірий — жодна адреса не встигає в межах фільтрів. Що насиченіший колір, то більша частка адрес, які встигають.')}</p>`
    + `<h3>${T('Як рахується час')}</h3><ul>`
    + li(T('Від дверей до дверей: пішки до зупинки, {buffer} запасу на посадку, поїздки з пересадками і пішки від зупинки до клініки. Очікування вдома не входить — ви виходите якраз вчасно.', { buffer: mn(buf) }))
    + li(T('Пішки — {speed} вулицями й стежками OpenStreetMap: до зупинки не більше {access}, від зупинки до клініки — до {egress}, дорога зовсім без транспорту — до {walk}.', {
      speed: `${kmh}${NBSP}${T('км/год')}`, access: mn(me.maxAccessWalkMinutes ?? 30), egress: mn(me.maxEgressWalkMinutes ?? 20), walk: mn(me.maxWalkOnlyMinutes ?? 30),
    }))
    + li(T('На пересадку — щонайменше {min}, пішки між зупинками — до {walk}. Якщо ви не виходите, а вагон чи автобус лише їде далі під іншим номером, це не пересадка.', {
      min: F.dur(me.minTransferSeconds ?? 60), walk: mn(me.maxTransferWalkMinutes ?? 8),
    }))
    + li(T('Ліміт перевіряється до секунди: при ліміті {limit} дорога {ok} встигає, а {late} — уже ні. Хвилини у списках округлено вгору.', { limit: mn(lim), ok: `${lim}:00`, late: `${lim}:01` }))
    + li(T('Серед рейсів, що встигають, раніший виїзд обирається лише тоді, коли він скорочує дорогу більше, ніж на скільки раніше доведеться вийти. Тож трамвай на 26 хв, що привозить за хвилину до терміну, кращий за трамвай на 25 хв, що привозить на годину раніше.'))
    + li(T('Якщо вибраний маршрут привозить більш ніж на {min} раніше, він має позначку.', { min: mn(m.earlyArrivalFlagMinutes ?? 15) }))
    + li(T('«Менше пересадок» спершу показує варіанти з меншою кількістю пересадок, а серед них — швидші; «Найшвидше» — навпаки.'))
    + `</ul><h3>${T('Зони, райони, зупинки')}</h3><ul>`
    + li(T('<b>Зони</b> — квадрати {size}. У кожному перевірено до {n} {addr}, рівномірно розкиданих по квадрату; показано медіанний час і частку адрес, що встигають.', { size: m2, n: spc, addr: F.addrWord(spc) }))
    + li(T('<b>Райони</b> — {n} міських частин Праги (MOMC). Для району зведено ті самі перевірені адреси, що лежать у його межах. Вище стоять райони з більшою часткою адрес, що встигають, далі — за пересадками й часом відповідно до вибраного порядку.', { n: m.counts?.districts ?? 57 }))
    + li(T('<b>Зупинки</b> — час від самої зупинки, з тим самим запасом {buffer} на посадку, але без дороги до неї.', { buffer: mn(buf) }))
    + `</ul><h3>${T('Перевірити свою адресу')}</h3>`
    + `<p>${T('Введіть у пошук угорі вулицю з номером будинку; діакритику можна не ставити: «Vinohradska 12» знайде Vinohradská 12. Або натисніть «Перевірити будинок на карті» й клацніть потрібне місце; так само працює правий клік, а на телефоні — довге натискання.')}</p>`
    + `<p>${T('Маршрут рахується від найближчого будинку з адресою в радіусі {r} від точки, а якщо такого немає — від найближчої вулиці не далі ніж {max}.', {
      r: `60${NBSP}${T('м')}`, max: `${me.snapMaxDistanceMeters ?? 150}${NBSP}${T('м')}`,
    })}</p>`
    + `<h3>${T('Для рієлтора')}</h3>`
    + `<p>${T('«Копіювати для рієлтора (CZ)» копіює короткий список чеською для відкритої вкладки з тими самими фільтрами; кількість позицій вибирається поруч. CSV — повний список для таблиці.')}</p>`
    + `<h3 id="h-data" tabindex="-1">${T('Дані й оновлення')}</h3><div id="hData" tabindex="-1">${dh}</div>`
    + `<h3>${T('Обмеження')}</h3><ul>`
    + li(T('Лише плановий розклад: затримки, аварії й заміну автобусами, оголошену пізніше, не враховано. Перед важливою поїздкою перевірте маршрут в IDOS — кнопка є під кожним маршрутом.'))
    + (c.entranceApproximate ? li(T('Вхід до клініки на карті визначено приблизно.')) : '')
    + li(T('Розклад береться саме на вибрану дату, тож вихідні й свята — такі, як їх запланувала PID.'))
    + li(T('Це орієнтир, а не гарантія. Перед підписанням договору оренди проїдьте маршрут самі в той час, коли їздитимете.'))
    + `</ul><h3>${T('Джерела й ліцензії')}</h3><ul>`
    + li(T('Розклад — {link} (ROPID), {licence}.', { link: ext('https://pid.cz/o-systemu/opendata/', T('відкриті дані PID')), licence: `CC${NBSP}BY` }))
    + li(T('Адреси й межі районів — RÚIAN © {link}, {licence}.', { link: ext('https://cuzk.gov.cz/', 'ČÚZK'), licence: `CC${NBSP}BY${NBSP}4.0` }))
    + li(T('Вулиці, стежки й підкладка карти — © {link}, ODbL.', { link: ext('https://www.openstreetmap.org/copyright', T('учасники OpenStreetMap')) }))
    + li(T('Карта — {link} (BSD-2-Clause).', { link: ext('https://leafletjs.com/', 'Leaflet') }))
    + '</ul>';
}

function helpDataHtml() {
  const m = S.meta;
  const u = upd();
  const rows = [];
  const row = (k, v, sub) => rows.push(`<tr><td>${k}</td><td>${v}${sub ? `<small>${sub}</small>` : ''}</td></tr>`);
  if (m?.ready) {
    const src = m.sources ?? {};
    const n = m.counts ?? {};
    const vf = isoOf(m.validFrom); const vt = isoOf(m.validTo);
    row(T('Розклад PID'), vf && vt ? `${F.dateShort(vf)} – ${F.dateLong(vt)}` : '—', T('завантажено {when}', { when: F.stamp(src.gtfs?.downloaded) }));
    row(T('Адреси RÚIAN'), n.addresses != null ? `${F.nf(n.addresses)} ${Tn(n.addresses, 'адреса|адреси|адрес')}` : '—',
      T('завантажено {when}', { when: F.stamp(src.ruian?.downloaded) }));
    row(T('Райони MOMC'), n.districts != null ? `${n.districts} ${Tn(n.districts, 'район|райони|районів')}` : '—',
      T('завантажено {when}', { when: F.stamp(src.momc?.downloaded) }));
    row(T('Вулиці OSM'), T('завантажено {when}', { when: F.stamp(src.osm?.downloaded) }));
    row(T('Версія даних'), esc(m.version ?? '—'), m.activated ? T('активна з {when}', { when: F.stamp(m.activated) }) : '');
  }
  let next = '';
  if (u.enabled && u.nextRun) {
    const [d, t] = String(u.nextRun).split(' ');
    if (isoOf(d)) next = T('наступне: {date}, {time}', { date: F.dateShort(d), time: esc(t ?? '') });
  }
  row(T('Автооновлення'), u.enabled ? T('щодня о {time}', { time: esc(u.dailyAt ?? m?.method?.updateDailyAt ?? '') }) : T('вимкнено'), next);
  row(T('Останнє успішне'), u.lastSuccess ? F.stamp(u.lastSuccess) : T('ще не було'));
  if (failedLast(u)) row(T('Остання помилка'), F.stamp(u.lastError.at), esc(u.lastError.message ?? ''));
  const tail = u.running || u.importRunning ? `<p class="muted">${T('Оновлення виконується…')}</p>`
    : u.enabled ? `<p><button type="button" class="btn small" data-act="update">${T('Оновити зараз')}</button></p>`
      : `<p class="muted">${T('Щоб оновити дані, виконайте <code>npm run import</code> — сервер підхопить нову версію сам.')}</p>`;
  return `<table><tbody>${rows.join('')}</tbody></table>${tail}`;
}

/** Refreshes the data section of an open help dialog (only when it changed, keeping focus inside). */
function renderHelpData() {
  if (!els.help.open) return;
  const box = $('hData');
  if (!box) return;
  const dh = helpDataHtml();
  if (box.dataset.sig === dh) return;
  const hadFocus = box.contains(document.activeElement);
  box.innerHTML = dh;
  box.dataset.sig = dh;
  if (hadFocus) (box.querySelector('[data-act]') ?? box).focus({ preventScroll: true });
}

// ------------------------------------------------------------------ shortlist for a realtor

let copying = false;
async function copyShortlist() {
  if (copying || !S.data || !S.filters) return;
  copying = true;
  setBusy('copy', T('Готую список…'));
  try {
    const text = await api(`/api/shortlist?kind=${S.tab}&limit=${encodeURIComponent(els.copyN.value)}&${qs()}`, { text: true });
    try {
      await navigator.clipboard.writeText(text);
      toast(T('Список для рієлтора скопійовано — вставте його в лист чи месенджер.'));
    } catch {
      els.textArea.value = text;
      els.textDlg.showModal();
      els.textArea.focus();
      els.textArea.select();
    }
  } catch (err) {
    toast(err.message);
  } finally {
    setBusy('copy');
    copying = false;
    updateExport();
  }
}
els.copyBtn.addEventListener('click', copyShortlist);
els.csvBtn.addEventListener('click', (e) => { if (els.csvBtn.getAttribute('aria-disabled') === 'true') e.preventDefault(); });

// ------------------------------------------------------------------ data status, polling, no-data state

function renderPill() {
  const u = upd();
  const m = S.meta;
  let cls = '';
  let text;
  let title = T('Дані й оновлення');
  if (!m || S.offline) { cls = 'error'; text = T('Немає зв’язку'); title = T('Сервер недоступний'); }
  else if (u.running || u.importRunning) { cls = 'running'; text = T('Оновлюю дані…'); }
  else if (!m.ready) { cls = 'error'; text = T('Немає даних'); }
  else {
    const vt = isoOf(m.validTo);
    text = vt ? T('Розклад до {date}', { date: F.dateShort(vt) }) : T('Розклад PID');
    if (failedLast(u)) { cls = 'error'; title = T('Останнє оновлення не вдалося: {message}', { message: u.lastError.message ?? '' }); }
  }
  els.dataInfo.className = `data-info${cls ? ` ${cls}` : ''}`;
  els.dataInfo.querySelector('span').textContent = text;
  els.dataInfo.title = title;
  els.dataInfo.setAttribute('aria-label', `${T('Дані й оновлення')}: ${text}`);
}

function schedulePoll(ms) {
  clearTimeout(S.pollT);
  const u = upd();
  S.pollT = setTimeout(poll, ms ?? (u.running || u.importRunning || !S.meta?.ready ? 5000 : 60000));
}

async function poll() {
  if (document.hidden) return;
  let st;
  try {
    st = await api('/api/status');
  } catch {
    S.offline = true;
    renderPill();
    schedulePoll(15000);
    return;
  }
  if (S.offline) {
    S.offline = false;
    loadAll();
    return;
  }
  S.update = st.update;
  if (S.meta) S.meta.update = st.update;
  renderPill();
  renderHelpData();
  if (!S.meta || st.ready !== !!S.meta.ready) {
    loadAll();
    return;
  }
  if (!S.meta.ready) renderNotReady();
  schedulePoll();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) schedulePoll(300); });

function setNoData(on) {
  $('filters').inert = on;
  $('search').inert = on;
  els.listView.inert = on;
  els.pointBtn.disabled = on;
  document.body.classList.toggle('no-data', on);
}

let readySig = '';
/** No data version on the server yet (first import, failed import or no updater): explain and offer the next step. */
function renderNotReady() {
  if (S.sel) closeDetail();
  S.qCtl?.abort();
  S.qSeq++;
  setBusy('query');
  S.data = null;
  S.version = null;
  for (const mp of [S.zoneById, S.districtByIndex, S.stopByGroup, S.cellRows, S.cellLayers, S.distLayers, S.stopLayers]) mp.clear();
  for (const g of [cellG, distG, stopsG, railG, busG, hoverG]) g.clearLayers();
  S.stopsFor = null;
  S.linesKey = null;
  const u = upd();
  let kind = 'warn';
  let title = T('Даних ще немає');
  let html;
  let acts;
  if (u.running || u.importRunning) {
    title = T('Завантажую дані…');
    html = `${T('Розклад PID, адреси RÚIAN і карта OpenStreetMap — разом близько 1 ГБ; перше завантаження триває кілька хвилин.')} ${T('Карта з’явиться сама, щойно дані будуть готові.')}`;
    acts = [];
  } else if (failedLast(u)) {
    kind = 'err';
    title = T('Не вдалося завантажити дані');
    html = esc(u.lastError.message ?? '');
    acts = [u.enabled ? ['update', T('Спробувати ще раз'), true] : ['reload', T('Перевірити ще раз'), true]];
  } else if (u.enabled) {
    html = esc(S.meta?.message ?? '');
    acts = [['update', T('Завантажити дані'), true]];
  } else {
    html = T('Виконайте <code>npm run import</code> у папці програми (перше завантаження ≈ 1 ГБ), а потім оновіть сторінку.');
    acts = [['reload', T('Перевірити ще раз'), true]];
  }
  const sig = JSON.stringify([kind, title, html, acts]);
  if (readySig !== sig || noticeId !== 'ready') {
    showNotice('ready', kind, title, html, acts);
    readySig = sig;
  }
  renderList();
  renderSummary();
  updateExport();
  renderPill();
}

// ------------------------------------------------------------------ filter inputs

const applySoon = debounce(applyInputs, 400);
const applyMaxSoon = debounce(applyInputs, 600);

/** Puts the current filter value back into an input left invalid; true when it did. */
function restoreInput(el) {
  const f = S.filters;
  if (!f) return false;
  if (el === els.fDate && !F.validIso(el.value)) { el.value = f.date; updateWeekday(); return true; }
  if (el === els.fTime && !F.validTime(el.value)) { el.value = f.time; return true; }
  if (el === els.fMax && !validMax(el.value)) {
    el.value = f.max;
    toast(T('Максимум хвилин — від 1 до {max}.', { max: S.meta?.limits?.maxMinutesUpperBound ?? 90 }));
    return true;
  }
  return false;
}

for (const el of [els.fDate, els.fTime]) {
  el.addEventListener('input', () => applySoon());
  el.addEventListener('blur', () => { applySoon.cancel(); restoreInput(el); applyInputs(); });
}
els.fMax.addEventListener('input', () => applyMaxSoon());
els.fMax.addEventListener('change', () => { if (!restoreInput(els.fMax)) applyMaxSoon(); });
els.fMax.addEventListener('blur', () => { applyMaxSoon.cancel(); restoreInput(els.fMax); applyInputs(); });
els.fTr.addEventListener('change', () => applyInputs());
els.fSort.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-v]');
  if (!b || !S.filters) return;
  setSortButtons(b.dataset.v);
  applyInputs();
});
els.fSort.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) || !S.filters) return;
  e.preventDefault();
  const order = ['transfers', 'fastest'];
  const v = order[(order.indexOf(els.fSort.dataset.value) + 1) % order.length];
  setSortButtons(v);
  els.fSort.querySelector(`[data-v="${v}"]`)?.focus();
  applyInputs();
});

new ResizeObserver(() => map.invalidateSize({ pan: false })).observe(els.map);

// ------------------------------------------------------------------ ranking query and data loading

/** Fetches the ranking for the current filters; resolves to 'ok', 'error' or 'stale' (superseded). */
async function runQuery() {
  if (!S.filters || !S.version) return 'stale';
  const seq = ++S.qSeq;
  S.qCtl?.abort();
  const ctl = new AbortController();
  S.qCtl = ctl;
  if (S.data) els.list.classList.add('stale');
  setBusy('query', T('Рахую маршрути…'));
  try {
    const data = await api(`/api/query?${qs()}`, { signal: ctl.signal });
    if (seq !== S.qSeq) return 'stale';
    S.zoneById = new Map(data.zones.map((z) => [z.id, z]));
    S.districtByIndex = new Map(data.districts.map((d) => [d.index, d]));
    S.stopByGroup = new Map(data.stops.map((s) => [s.group, s]));
    S.cellRows = new Map(data.cells.map((r) => [r[0], r]));
    prepare(data);
    S.data = data;
    S.outOfRange = null;
    S.qError = null;
    hideNotice('range');
    hideNotice('query');
    S.shown = PAGE;
    applyTabToMap();
    renderList();
    renderSummary();
    updateExport();
    return 'ok';
  } catch (err) {
    if (err.name === 'AbortError' || seq !== S.qSeq) return 'stale';
    S.data = null;
    S.zoneById = new Map();
    S.districtByIndex = new Map();
    S.stopByGroup = new Map();
    S.cellRows = new Map();
    if (err.status === 422 && err.body?.error === 'out_of_range') {
      S.outOfRange = err.body;
      S.qError = null;
      const vf = isoOf(err.body.validFrom) ?? isoOf(S.meta?.validFrom);
      const vt = isoOf(err.body.validTo) ?? isoOf(S.meta?.validTo);
      const dd = isoOf(S.meta?.defaults?.date);
      showNotice('range', 'warn', T('Дата поза розкладом'),
        vf && vt ? T('Розклад PID є лише на {from} – {to}, тож оберіть дату з цього проміжку.', { from: F.dateShort(vf), to: F.dateLong(vt) }) : esc(err.message),
        dd ? [['default-date', T('Повернутися до {date}', { date: F.dateShort(dd) }), true]] : []);
    } else if (err.status === 503) {
      loadAll();
      return 'error';
    } else {
      S.qError = err;
      S.outOfRange = null;
      showNotice('query', 'err', T('Не вдалося розрахувати'), esc(err.message), [['retry', T('Спробувати ще раз'), true]]);
    }
    applyTabToMap();
    renderList();
    renderSummary();
    updateExport();
    return 'error';
  } finally {
    if (seq === S.qSeq) {
      setBusy('query');
      els.list.classList.remove('stale');
    }
  }
}

/** «Kateřinská 487/18, Nové Město, 120 00 Praha 2» → «Kateřinská 487/18, Praha 2». */
function shortAddr(a) {
  const p = String(a).split(',').map((s) => s.trim()).filter(Boolean);
  return p.length > 1 ? `${p[0]}, ${p.at(-1).replace(/^\d{3}\s?\d{2}\s+/, '')}` : String(a);
}

let loading = null;
let loadAgain = false;
/** (Re)loads meta, map geometry and the ranking; calls made while loading are coalesced into one more pass. */
function loadAll() {
  if (loading) {
    loadAgain = true;
    return loading;
  }
  loading = (async () => {
    try {
      do {
        loadAgain = false;
        await loadOnce();
      } while (loadAgain);
    } catch (err) {
      showNotice('ready', 'err', T('Помилка програми'), esc(err.message), [['reload', T('Спробувати ще раз'), true]]);
      readySig = '';
      schedulePoll(15000);
    } finally {
      loading = null;
    }
  })();
  return loading;
}

async function loadOnce() {
  clearTimeout(S.pollT);
  let m;
  try {
    m = await api('/api/meta');
  } catch (err) {
    S.offline = true;
    showNotice('ready', 'err', T('Сервер недоступний'), esc(err.message), [['reload', T('Спробувати ще раз'), true]]);
    readySig = '';
    renderPill();
    renderList();
    schedulePoll(15000);
    return;
  }
  S.offline = false;
  S.meta = m;
  S.update = m.update;
  if (m.clinic?.name) els.clinicName.textContent = m.clinic.name.replace(/\s+Prague$/i, '');
  if (m.clinic?.address) {
    els.clinicAddr.textContent = shortAddr(m.clinic.address);
    els.clinicAddr.title = m.clinic.address;
  }
  renderPill();
  if (!m.ready) {
    setNoData(true);
    renderNotReady();
    schedulePoll();
    return;
  }
  setNoData(false);
  if (!S.initialized) initFromUrl();
  else S.filters = cleanFilters(S.filters ?? {});
  writeFilters();
  syncTabs();
  if (m.version !== S.version) {
    try {
      const [cells, dists] = await Promise.all([api('/api/geo/cells'), api('/api/geo/districts')]);
      buildCells(cells);
      buildDistricts(dists);
    } catch (err) {
      showNotice('ready', 'err', T('Не вдалося завантажити карту'), esc(err.message), [['reload', T('Спробувати ще раз'), true]]);
      readySig = '';
      schedulePoll(15000);
      return;
    }
    S.version = m.version;
    S.linesKey = null;
    S.stopsFor = null;
  }
  placeClinic(m.clinic);
  hideNotice('ready');
  loadLines();
  await runQuery();
  const first = !S.loadedOnce;
  S.loadedOnce = true;
  const p = S.pendingSel;
  S.pendingSel = null;
  if (p) select(p, { from: 'url' });
  else if (first) fitPrague();
  else if (S.sel) renderDetail({ from: 'refresh', fit: false });
  schedulePoll();
}

syncTabs();
renderList();
renderLegend();
updateExport();
loadAll();
