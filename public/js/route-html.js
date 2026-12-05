// HTML of route cards: line plates, the PID-style timeline, minute split and reason texts. Pure string builders.
import {
  esc, NBSP, minTxt, trTxt, trWith, upToTr, meters, dur, stopsTxt, hex6, inkOn, guessLine, MODE_UK,
} from './format.js';

/** PID line plate; `info` = { mode, color, night } of the line (guessed from the number when missing). */
export function badge(line, info) {
  const i = info ?? guessLine(line);
  const bg = hex6(i.color) ?? '#555555';
  const cls = `ln${i.mode === 'metro' ? ' metro' : ''}${i.night ? ' night' : ''}`;
  const title = `${MODE_UK[i.mode] ?? 'лінія'} ${line}${i.night ? ', нічна' : ''}`;
  return `<span class="${cls}" style="background:${bg};color:${inkOn(bg)}" title="${esc(title)}">${esc(line)}</span>`;
}

export const badges = (lines, lineOf) => lines.map((l) => badge(l, lineOf(l))).join('');

const plat = (p) => (p ? ` <span class="plat">платф.${NBSP}${esc(p)}</span>` : '');

/** Why an origin (stop, district) has no route inside the limits. */
export function reasonText(r, q, method = {}) {
  if (!r) return '';
  const allowed = q.maxTransfers === 0 ? 'дозволено лише прямі' : `дозволено ${upToTr(q.maxTransfers)}`;
  switch (r.kind) {
    case 'minutes':
      return `Найшвидше — ${minTxt(r.minutes)}${r.transfers ? `, ${trTxt(r.transfers)}` : ''}: довше за ${q.maxMinutes}${NBSP}хв.`;
    case 'transfers':
      return `Вкладається в ${minTxt(r.minutes)}, але ${trWith(r.transfers)} — ${allowed}.`;
    case 'no_route':
      return `Не знайдено жодного маршруту, що встигає до ${q.time}.`;
    case 'no_stops':
      return `Поблизу немає зупинок PID у межах ${method.maxAccessWalkMinutes ?? 30}${NBSP}хв пішки, а пішки до клініки задалеко.`;
    case 'no_points':
      return 'У районі немає адрес для перевірки.';
    case 'error':
      return 'Помилка розрахунку — результат району ненадійний.';
    case 'no_service':
      return 'У цей час звідси нічого не їде.';
    default:
      return '';
  }
}

/** Large total, transfers, walking, line plates. */
function headHtml(j, lineOf) {
  const walk = j.kind === 'walk' ? meters(j.walkMeters) : j.walkMeters > 0 ? `пішки ${minTxt(j.walkMin)} · ${meters(j.walkMeters)}` : '';
  const lines = j.lines?.length ? `<div class="rh-lines">${badges(j.lines, lineOf)}</div>` : '';
  return `<div class="route-head"><div class="big">${j.minutes}<small>хв</small></div>`
    + `<div class="rh"><b>${j.kind === 'walk' ? 'лише пішки' : trTxt(j.transfers)}</b>${walk ? ` · ${walk}` : ''}${lines}</div></div>`;
}

const EARLY_WHY = {
  fastest: 'пізніші рейси або не встигають, або помітно довші в дорозі',
  transfers: 'пізніші рейси або не встигають, або мають більше пересадок чи помітно довші в дорозі',
};

/** Leaving and arrival times; `sort` = mode the route was chosen by (none for the closest route outside the limits). */
function timesHtml(j, sort) {
  const go = `Вийти о <time>${j.leave}</time> → у клініці о <time>${j.arrive}</time>`;
  if (j.kind === 'walk') return `<p class="times">${go}</p>`;
  let h = `<p class="times">${go} · ${j.early > 0 ? `запас ${minTxt(j.early)} (до ${j.deadline})` : 'впритул'}</p>`;
  if (j.earlyFlag) h += `<div class="early">Приїзд на ${minTxt(j.early)} раніше${EARLY_WHY[sort] ? `: ${EARLY_WHY[sort]}` : ''}.</div>`;
  return h;
}

function splitHtml(j) {
  const parts = [['w', j.walkMin, 'пішки'], ['q', j.waitMin, 'очікування'], ['v', j.rideMin, 'у транспорті']].filter((p) => p[1] > 0);
  if (parts.length < 2) return '';
  const label = parts.map(([, m, t]) => `${t} ${minTxt(m)}`).join(', ');
  return `<div class="split" role="img" aria-label="${esc(label)}">${parts.map(([c, m]) => `<i class="${c}" style="flex:${m} 1 0"></i>`).join('')}</div>`
    + `<div class="split-legend">${parts.map(([c, m, t]) => `<span class="${c}">${t} ${minTxt(m)}</span>`).join('')}</div>`;
}

const row = (cls, tm, dot, body, style = '') => `<li class="${cls}"${style ? ` style="${style}"` : ''}><span class="tm">${tm}</span>`
  + `<span class="rail">${dot ? '<i class="dot"></i>' : ''}</span><div class="bd">${body}</div></li>`;
const streetsTxt = (s) => (s?.length ? ` · ${s.map(esc).join(' → ')}` : '');
const color = (c) => hex6(c) ?? '#131a24';

/** Timeline of one route: start, walks, waits, rides (with through-running vehicles), transfers, arrival. */
export function timelineHtml(j, origin, ctx) {
  const rows = [];
  const startSub = origin?.kind === 'stop' ? 'старт на зупинці' : origin?.kind === 'point' ? 'старт з точки на карті' : 'вийти з дому';
  rows.push(row('node start', `<time>${j.leave}</time>`, true, `<div class="h">${esc(origin?.label ?? 'Старт')}</div><div class="d">${startSub}</div>`));
  const st = j.steps;
  for (let i = 0; i < st.length; i++) {
    const s = st[i];
    if (s.type === 'walk') {
      let h; let d = '';
      if (s.purpose === 'station') {
        h = s.platform ? `Перехід до платформи ${esc(s.platform)} · ${dur(s.seconds)}` : `Перехід на зупинці · ${dur(s.seconds)}`;
      } else if (s.purpose === 'access') {
        h = `Пішки ${dur(s.seconds)} · ${meters(s.meters)}`;
        d = `до зупинки ${esc(s.to)}${s.platform ? ` (платформа ${esc(s.platform)})` : ''}${streetsTxt(s.streets)}`;
      } else {
        h = `Пішки ${dur(s.seconds)} · ${meters(s.meters)}`;
        d = `до клініки${streetsTxt(s.streets)}`;
      }
      rows.push(row('walk', '', false, `<div class="h">${h}</div>${d ? `<div class="d">${d}</div>` : ''}`));
    } else if (s.type === 'wait') {
      if (s.purpose === 'buffer') rows.push(row('wait', '', false, `<div class="d">Запас ${dur(s.seconds)} на зупинці до відправлення</div>`));
      else if (s.seconds > 0) rows.push(row('wait', '', false, `<div class="d">Очікування ${dur(s.seconds)}</div>`));
    } else if (s.type === 'transfer') {
      const w = st[i + 1]?.type === 'wait' ? st[i + 1] : null;
      if (s.samePlatform) {
        rows.push(row('wait', '', false, `<div class="d">Пересадка на тій самій платформі · ${dur(s.seconds + (w?.seconds ?? 0))}</div>`));
        if (w) i++;
      } else {
        rows.push(row('walk', '', false, `<div class="h">Пересадка: пішки ${dur(s.seconds)} · ${meters(s.meters)}</div>`
          + `<div class="d">до ${esc(s.to)}${s.platform ? ` (платформа ${esc(s.platform)})` : ''}</div>`));
      }
    } else if (s.type === 'ride') {
      const c = color(s.color);
      const info = ctx.lineOf(s.line, s);
      if (!s.continues) rows.push(row('ride from', `<time>${s.dep}</time>`, true, `<div class="h">${esc(s.from)}${plat(s.fromPlatform)}</div>`, `--c:${c}`));
      rows.push(row('ride mid', '', false, `${badge(s.line, info)}<span class="hs">→ ${esc(s.headsign || s.to)}</span>`
        + `<span class="d">${MODE_UK[s.mode] ?? ''} · ${stopsTxt(s.stops)} · ${dur(s.seconds)}</span>`, `--c:${c}`));
      const next = st[i + 1];
      if (next?.type === 'ride' && next.continues) {
        const nc = color(next.color);
        const stay = next.layover > 0 ? ` · стоїть ${dur(next.layover)}` : '';
        rows.push(row('ride via', `<time>${s.arr}</time><small>${next.dep}</small>`, true,
          `<div class="h">${esc(s.to)}</div><div class="d">не виходьте — вагон їде далі як ${badge(next.line, ctx.lineOf(next.line, next))}${stay}</div>`,
          `--c0:${c};--c:${nc}`));
      } else {
        rows.push(row('ride to', `<time>${s.arr}</time>`, true, `<div class="h">${esc(s.to)}${plat(s.toPlatform)}</div>`, `--c:${c}`));
      }
    }
  }
  const sub = `${esc(ctx.clinic.address)}${j.clinicApproximate ? ' · вхід визначено приблизно' : ''}`;
  rows.push(row('node end', `<time>${j.arrive}</time>`, true, `<div class="h">${esc(ctx.clinic.name)}</div><div class="d">${sub}</div>`));
  return `<ol class="tl">${rows.join('')}</ol>`;
}

/** Complete journey block: head, times, minute split, timeline and the IDOS link. */
export function journeyHtml(j, origin, ctx, sort) {
  const idos = j.idos
    ? `<div class="route-links"><a class="btn small" href="${esc(j.idos)}" target="_blank" rel="noopener">Перевірити в IDOS ↗</a></div>`
    : '';
  return `${headHtml(j, ctx.lineOf)}${timesHtml(j, sort)}${splitHtml(j)}${timelineHtml(j, origin, ctx)}${idos}`;
}

/** What the alternative gains over the main route (an alternative is never worse on both counts of its mode). */
export function altWhy(main, alt) {
  if (alt.why !== 'fastest') return 'менше пересадок';
  const shorter = alt.minutes < main.minutes; const later = alt.leaveSec > main.leaveSec;
  if (shorter && later) return 'коротша дорога й пізніший вихід';
  return shorter ? 'коротша дорога' : 'пізніший вихід';
}

/** Route section of a card: best route (+ alternative), or the closest route outside the limits with the reason. */
export function routeHtml(r, ctx) {
  const q = r.query;
  if (r.main) {
    let h = `<div class="route">${journeyHtml(r.main, r.origin, ctx, q.sort)}</div>`;
    if (r.alt) {
      h += `<details class="alt"><summary>Альтернатива: ${altWhy(r.main, r.alt)} <span>— вийти о ${r.alt.leave}, ${minTxt(r.alt.minutes)},`
        + ` ${trTxt(r.alt.transfers)}</span></summary><div class="route">${journeyHtml(r.alt, r.origin, ctx, r.alt.why)}</div></details>`;
    }
    return h;
  }
  if (r.closest) {
    const c = r.closest;
    const text = r.reason === 'minutes'
      ? `Не вкладається: найшвидший маршрут — ${minTxt(c.minutes)}, довше за ${q.maxMinutes}${NBSP}хв.`
      : `Не вкладається: у межах ${q.maxMinutes}${NBSP}хв є лише маршрут ${trWith(c.transfers)} (дозволено ${upToTr(q.maxTransfers)}).`;
    return `<div class="note warn">${text} Нижче — найближчий варіант.</div><div class="route">${journeyHtml(c, r.origin, ctx)}</div>`;
  }
  return `<div class="note err">${reasonText({ kind: r.reason }, q, ctx.method)}</div>`;
}

/** One-line description of a journey for list items: «42 хв · 1 пересадка». */
export const shortJourney = (j) => `${minTxt(j.minutes)} · ${j.kind === 'walk' ? 'пішки' : trTxt(j.transfers)}`;
