// HTML of route cards: line plates, the PID-style timeline, minute split and reason texts. Pure string builders.
import {
  esc, NBSP, minTxt, trTxt, trWith, upToTr, meters, dur, stopsTxt, hex6, inkOn, guessLine, modeName,
} from './format.js';
import { T } from './i18n.js';

/** PID line plate; `info` = { mode, color, night } of the line (guessed from the number when missing). */
export function badge(line, info) {
  const i = info ?? guessLine(line);
  const bg = hex6(i.color) ?? '#555555';
  const cls = `ln${i.mode === 'metro' ? ' metro' : ''}${i.night ? ' night' : ''}`;
  const title = `${modeName(i.mode) ?? T('лінія')} ${line}${i.night ? `, ${T('нічна')}` : ''}`;
  return `<span class="${cls}" style="background:${bg};color:${inkOn(bg)}" title="${esc(title)}">${esc(line)}</span>`;
}

export const badges = (lines, lineOf) => lines.map((l) => badge(l, lineOf(l))).join('');

const plat = (p) => (p ? ` <span class="plat">${T('платф.')}${NBSP}${esc(p)}</span>` : '');

/** Why an origin (stop, district) has no route inside the limits. */
export function reasonText(r, q, method = {}) {
  if (!r) return '';
  const allowed = q.maxTransfers === 0 ? T('дозволено лише прямі') : T('дозволено {transfers}', { transfers: upToTr(q.maxTransfers) });
  switch (r.kind) {
    case 'minutes':
      return T('Найшвидше — {min}{tr}: довше за {limit}.', { min: minTxt(r.minutes), tr: r.transfers ? `, ${trTxt(r.transfers)}` : '', limit: minTxt(q.maxMinutes) });
    case 'transfers':
      return T('Вкладається в {min}, але {trWith} — {allowed}.', { min: minTxt(r.minutes), trWith: trWith(r.transfers), allowed });
    case 'no_route':
      return T('Не знайдено жодного маршруту, що встигає до {time}.', { time: q.time });
    case 'no_stops':
      return T('Поблизу немає зупинок PID у межах {walk} пішки, а пішки до клініки задалеко.', { walk: minTxt(method.maxAccessWalkMinutes ?? 30) });
    case 'no_points':
      return T('У районі немає адрес для перевірки.');
    case 'error':
      return T('Помилка розрахунку — результат району ненадійний.');
    case 'no_service':
      return T('У цей час звідси нічого не їде.');
    default:
      return '';
  }
}

/** Large total, transfers, walking, line plates. */
function headHtml(j, lineOf) {
  const walk = j.kind === 'walk' ? meters(j.walkMeters) : j.walkMeters > 0 ? `${T('пішки')} ${minTxt(j.walkMin)} · ${meters(j.walkMeters)}` : '';
  const lines = j.lines?.length ? `<div class="rh-lines">${badges(j.lines, lineOf)}</div>` : '';
  return `<div class="route-head"><div class="big">${j.minutes}<small>${T('хв')}</small></div>`
    + `<div class="rh"><b>${j.kind === 'walk' ? T('лише пішки') : trTxt(j.transfers)}</b>${walk ? ` · ${walk}` : ''}${lines}</div></div>`;
}

const earlyWhy = (sort) => (sort === 'fastest' ? T('пізніші рейси або не встигають, або помітно довші в дорозі')
  : sort === 'transfers' ? T('пізніші рейси або не встигають, або мають більше пересадок чи помітно довші в дорозі') : '');

/** Leaving and arrival times; `sort` = mode the route was chosen by (none for the closest route outside the limits). */
function timesHtml(j, sort) {
  const go = T('Вийти о {leave} → у клініці о {arrive}', { leave: `<time>${j.leave}</time>`, arrive: `<time>${j.arrive}</time>` });
  if (j.kind === 'walk') return `<p class="times">${go}</p>`;
  let h = `<p class="times">${go} · ${j.early > 0 ? T('запас {min} (до {deadline})', { min: minTxt(j.early), deadline: j.deadline }) : T('впритул')}</p>`;
  if (j.earlyFlag) h += `<div class="early">${T('Приїзд на {min} раніше{why}.', { min: minTxt(j.early), why: earlyWhy(sort) ? `: ${earlyWhy(sort)}` : '' })}</div>`;
  return h;
}

function splitHtml(j) {
  const parts = [['w', j.walkMin, T('пішки')], ['q', j.waitMin, T('очікування')], ['v', j.rideMin, T('у транспорті')]].filter((p) => p[1] > 0);
  if (parts.length < 2) return '';
  const label = parts.map(([, m, t]) => `${t} ${minTxt(m)}`).join(', ');
  return `<div class="split" role="img" aria-label="${esc(label)}">${parts.map(([c, m]) => `<i class="${c}" style="flex:${m} 1 0"></i>`).join('')}</div>`
    + `<div class="split-legend">${parts.map(([c, m, t]) => `<span class="${c}">${t} ${minTxt(m)}</span>`).join('')}</div>`;
}

const row = (cls, tm, dot, body, style = '') => `<li class="${cls}"${style ? ` style="${style}"` : ''}><span class="tm">${tm}</span>`
  + `<span class="rail">${dot ? '<i class="dot"></i>' : ''}</span><div class="bd">${body}</div></li>`;
const platTxt = (p) => (p ? ` (${T('платформа {platform}', { platform: esc(p) })})` : '');
const streetsTxt = (s) => (s?.length ? ` · ${s.map(esc).join(' → ')}` : '');
const color = (c) => hex6(c) ?? '#131a24';

/** Timeline of one route: start, walks, waits, rides (with through-running vehicles), transfers, arrival. */
export function timelineHtml(j, origin, ctx) {
  const rows = [];
  const startSub = origin?.kind === 'stop' ? T('старт на зупинці') : origin?.kind === 'point' ? T('старт з точки на карті') : T('вийти з дому');
  rows.push(row('node start', `<time>${j.leave}</time>`, true, `<div class="h">${esc(origin?.label ?? T('Старт'))}</div><div class="d">${startSub}</div>`));
  const st = j.steps;
  for (let i = 0; i < st.length; i++) {
    const s = st[i];
    if (s.type === 'walk') {
      let h; let d = '';
      if (s.purpose === 'station') {
        h = s.platform ? T('Перехід до платформи {platform} · {dur}', { platform: esc(s.platform), dur: dur(s.seconds) }) : T('Перехід на зупинці · {dur}', { dur: dur(s.seconds) });
      } else if (s.purpose === 'access') {
        h = T('Пішки {dur} · {dist}', { dur: dur(s.seconds), dist: meters(s.meters) });
        d = `${T('до зупинки {stop}', { stop: esc(s.to) })}${platTxt(s.platform)}${streetsTxt(s.streets)}`;
      } else {
        h = T('Пішки {dur} · {dist}', { dur: dur(s.seconds), dist: meters(s.meters) });
        d = `${T('до клініки')}${streetsTxt(s.streets)}`;
      }
      rows.push(row('walk', '', false, `<div class="h">${h}</div>${d ? `<div class="d">${d}</div>` : ''}`));
    } else if (s.type === 'wait') {
      if (s.purpose === 'buffer') rows.push(row('wait', '', false, `<div class="d">${T('Запас {dur} на зупинці до відправлення', { dur: dur(s.seconds) })}</div>`));
      else if (s.seconds > 0) rows.push(row('wait', '', false, `<div class="d">${T('Очікування {dur}', { dur: dur(s.seconds) })}</div>`));
    } else if (s.type === 'transfer') {
      const w = st[i + 1]?.type === 'wait' ? st[i + 1] : null;
      if (s.samePlatform) {
        rows.push(row('wait', '', false, `<div class="d">${T('Пересадка на тій самій платформі · {dur}', { dur: dur(s.seconds + (w?.seconds ?? 0)) })}</div>`));
        if (w) i++;
      } else {
        rows.push(row('walk', '', false, `<div class="h">${T('Пересадка: пішки {dur} · {dist}', { dur: dur(s.seconds), dist: meters(s.meters) })}</div>`
          + `<div class="d">${T('до {stop}', { stop: esc(s.to) })}${platTxt(s.platform)}</div>`));
      }
    } else if (s.type === 'ride') {
      const c = color(s.color);
      const info = ctx.lineOf(s.line, s);
      if (!s.continues) rows.push(row('ride from', `<time>${s.dep}</time>`, true, `<div class="h">${esc(s.from)}${plat(s.fromPlatform)}</div>`, `--c:${c}`));
      rows.push(row('ride mid', '', false, `${badge(s.line, info)}<span class="hs">→ ${esc(s.headsign || s.to)}</span>`
        + `<span class="d">${modeName(s.mode) ?? ''} · ${stopsTxt(s.stops)} · ${dur(s.seconds)}</span>`, `--c:${c}`));
      const next = st[i + 1];
      if (next?.type === 'ride' && next.continues) {
        const nc = color(next.color);
        const stay = next.layover > 0 ? ` · ${T('стоїть {dur}', { dur: dur(next.layover) })}` : '';
        rows.push(row('ride via', `<time>${s.arr}</time><small>${next.dep}</small>`, true,
          `<div class="h">${esc(s.to)}</div><div class="d">${T('не виходьте — вагон їде далі як {line}{stay}', { line: badge(next.line, ctx.lineOf(next.line, next)), stay })}</div>`,
          `--c0:${c};--c:${nc}`));
      } else {
        rows.push(row('ride to', `<time>${s.arr}</time>`, true, `<div class="h">${esc(s.to)}${plat(s.toPlatform)}</div>`, `--c:${c}`));
      }
    }
  }
  const sub = `${esc(ctx.clinic.address)}${j.clinicApproximate ? ` · ${T('вхід визначено приблизно')}` : ''}`;
  rows.push(row('node end', `<time>${j.arrive}</time>`, true, `<div class="h">${esc(ctx.clinic.name)}</div><div class="d">${sub}</div>`));
  return `<ol class="tl">${rows.join('')}</ol>`;
}

/** Complete journey block: head, times, minute split, timeline and the IDOS link. */
export function journeyHtml(j, origin, ctx, sort) {
  const idos = j.idos
    ? `<div class="route-links"><a class="btn small" href="${esc(j.idos)}" target="_blank" rel="noopener">${T('Перевірити в IDOS ↗')}</a></div>`
    : '';
  return `${headHtml(j, ctx.lineOf)}${timesHtml(j, sort)}${splitHtml(j)}${timelineHtml(j, origin, ctx)}${idos}`;
}

/** What the alternative gains over the main route (an alternative is never worse on both counts of its mode). */
export function altWhy(main, alt) {
  if (alt.why !== 'fastest') return T('менше пересадок');
  const shorter = alt.minutes < main.minutes; const later = alt.leaveSec > main.leaveSec;
  if (shorter && later) return T('коротша дорога й пізніший вихід');
  return shorter ? T('коротша дорога') : T('пізніший вихід');
}

/** Route section of a card: best route (+ alternative), or the closest route outside the limits with the reason. */
export function routeHtml(r, ctx) {
  const q = r.query;
  if (r.main) {
    let h = `<div class="route">${journeyHtml(r.main, r.origin, ctx, q.sort)}</div>`;
    if (r.alt) {
      h += `<details class="alt"><summary>${T('Альтернатива: {why} <span>— вийти о {leave}, {min}, {tr}</span>', {
        why: altWhy(r.main, r.alt), leave: r.alt.leave, min: minTxt(r.alt.minutes), tr: trTxt(r.alt.transfers),
      })}</summary><div class="route">${journeyHtml(r.alt, r.origin, ctx, r.alt.why)}</div></details>`;
    }
    return h;
  }
  if (r.closest) {
    const c = r.closest;
    const text = r.reason === 'minutes'
      ? T('Не вкладається: найшвидший маршрут — {min}, довше за {limit}.', { min: minTxt(c.minutes), limit: minTxt(q.maxMinutes) })
      : T('Не вкладається: у межах {limit} є лише маршрут {trWith} (дозволено {transfers}).', {
        limit: minTxt(q.maxMinutes), trWith: trWith(c.transfers), transfers: upToTr(q.maxTransfers),
      });
    return `<div class="note warn">${text} ${T('Нижче — найближчий варіант.')}</div><div class="route">${journeyHtml(c, r.origin, ctx)}</div>`;
  }
  return `<div class="note err">${reasonText({ kind: r.reason }, q, ctx.method)}</div>`;
}

/** One-line description of a journey for list items: «42 хв · 1 пересадка». */
export const shortJourney = (j) => `${minTxt(j.minutes)} · ${j.kind === 'walk' ? T('пішки') : trTxt(j.transfers)}`;
