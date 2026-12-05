// Interface language: Ukrainian (the source texts in the code), Czech or English. The choice is kept in localStorage
// (or given as ?lang=cs) and applied on page load; switching reloads the page, filters stay in the URL.
import { STRINGS } from './strings.js';

export const LANGS = [
  { id: 'uk', code: 'UA', name: 'Українська', locale: 'uk-UA' },
  { id: 'cs', code: 'CZ', name: 'Čeština', locale: 'cs-CZ' },
  { id: 'en', code: 'EN', name: 'English', locale: 'en-GB' },
];
const BY_ID = new Map(LANGS.map((l) => [l.id, l]));
const STORE = 'malo.lang';
const DICT = { cs: new Map(), en: new Map() };
for (const [uk, cs, en] of STRINGS) { DICT.cs.set(uk, cs); DICT.en.set(uk, en); }

function remember(id) { try { localStorage.setItem(STORE, id); } catch { /* private mode: this page only */ } }

function initial() {
  if (typeof window === 'undefined') return 'uk';
  const fromUrl = new URLSearchParams(location.search).get('lang');
  if (BY_ID.has(fromUrl)) { remember(fromUrl); return fromUrl; }
  try { const saved = localStorage.getItem(STORE); if (BY_ID.has(saved)) return saved; } catch { /* no storage */ }
  return 'uk';
}

let lang = initial();
export const getLang = () => lang;
export const locale = () => BY_ID.get(lang).locale;
export function setLang(id, { persist = false } = {}) {
  if (!BY_ID.has(id)) return;
  lang = id;
  if (persist) remember(id);
}

const own = (key) => (lang === 'uk' ? key : DICT[lang].get(key));
const fill = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);

/** Text in the current language; `key` is the Ukrainian source, {name} placeholders come from `vars`. */
export const T = (key, vars) => fill(own(key) ?? key, vars);

function form(n, rule, count) {
  if (rule === 'en') return n === 1 ? 0 : 1;
  if (!Number.isInteger(n)) return rule === 'cs' && count > 3 ? 3 : 1;
  if (rule === 'cs') return n === 1 ? 0 : n >= 2 && n <= 4 ? 1 : 2;
  const a = Math.abs(n) % 100; const b = a % 10;
  if (a >= 11 && a <= 14) return 2;
  return b === 1 ? 0 : b >= 2 && b <= 4 ? 1 : 2;
}

/** Word agreeing with a number: Tn(5, 'зупинка|зупинки|зупинок') → «зупинок», «zastávek», «stops». */
export function Tn(n, key) {
  const t = own(key);
  const forms = (t ?? key).split('|');
  return forms[form(n, t ? lang : 'uk', forms.length)] ?? forms[forms.length - 1];
}

/** Translates the static page: text and placeholder/title/aria-label of every element marked data-i18n. */
export function translatePage(root = document) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    for (const node of el.childNodes) {
      if (node.nodeType !== 3) continue;
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.nodeValue);
      if (m[2]) node.nodeValue = m[1] + T(m[2]) + m[3];
    }
    for (const a of ['placeholder', 'title', 'aria-label']) if (el.hasAttribute(a)) el.setAttribute(a, T(el.getAttribute(a)));
  }
}
