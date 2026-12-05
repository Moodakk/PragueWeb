import fs from 'node:fs';
import { readCsv } from '../util/csv.js';
import { openZip } from '../util/zip.js';
import { sjtskToWgs } from '../util/geo.js';
import { log } from '../util/log.js';

const COLS = {
  adm: 'Kód ADM', momc: 'Kód MOMC', momcName: 'Název MOMC', mop: 'Název obvodu Prahy', part: 'Název části obce',
  street: 'Název ulice', typ: 'Typ SO', cp: 'Číslo domovní', co: 'Číslo orientační', coChar: 'Znak čísla orientačního',
  psc: 'PSČ', y: 'Souřadnice Y', x: 'Souřadnice X',
};

/** Finds the Prague address CSV either inside the national zip or as a plain file. */
async function openSource(file, obec) {
  if (file.toLowerCase().endsWith('.zip')) {
    const zip = await openZip(file);
    const name = zip.names().find((n) => n.endsWith(`_OB_${obec}_ADR.csv`));
    if (!name) { zip.close(); throw new Error(`RÚIAN zip does not contain obec ${obec}`); }
    return { stream: await zip.stream(name), name, close: () => zip.close() };
  }
  return { stream: fs.createReadStream(file), name: file, close: () => {} };
}

/**
 * Reads RÚIAN address points of one municipality.
 * Returns column arrays plus string tables; coordinates are converted from S-JTSK to WGS-84.
 */
export async function importRuian(file, { obec = '554782' } = {}) {
  const src = await openSource(file, obec);
  const rows = [];
  const streets = []; const streetIdx = new Map();
  const parts = []; const partIdx = new Map();
  const momc = new Map();
  const intern = (list, map, s) => { let i = map.get(s); if (i === undefined) { i = list.length; list.push(s); map.set(s, i); } return i; };
  let skipped = 0;
  let c = null;
  try {
    await readCsv(src.stream, { delimiter: ';', encoding: 'windows-1250' }, (f, header) => {
      if (!c) {
        c = {};
        for (const [k, name] of Object.entries(COLS)) {
          const i = header.get(name);
          if (i === undefined) throw new Error(`RÚIAN column missing: ${name}`);
          c[k] = i;
        }
      }
      const Y = Number(f[c.y].replace(',', '.')); const X = Number(f[c.x].replace(',', '.'));
      if (!Number.isFinite(Y) || !Number.isFinite(X) || Y === 0 || X === 0) { skipped++; return; }
      const [lat, lon] = sjtskToWgs(Y, X);
      const momcCode = Number(f[c.momc]);
      if (!momc.has(momcCode)) momc.set(momcCode, { kod: momcCode, nazev: f[c.momcName], obvod: f[c.mop] });
      rows.push({
        adm: Number(f[c.adm]), lat, lon, momc: momcCode,
        street: f[c.street] ? intern(streets, streetIdx, f[c.street]) : -1,
        part: intern(parts, partIdx, f[c.part]),
        ev: f[c.typ] === 'č.ev.' ? 1 : 0,
        cp: Number(f[c.cp]) || 0,
        co: Number(f[c.co]) || 0,
        coChar: f[c.coChar] ? f[c.coChar].trim().charCodeAt(0) : 0,
        psc: Number(f[c.psc]) || 0,
      });
    });
  } finally { src.close(); }
  rows.sort((a, b) => a.adm - b.adm);
  const n = rows.length;
  const out = {
    adm: new Int32Array(n), lat: new Float64Array(n), lon: new Float64Array(n), momc: new Int32Array(n),
    street: new Int32Array(n), part: new Int32Array(n), ev: new Uint8Array(n), cp: new Int32Array(n), co: new Int32Array(n),
    coChar: new Uint16Array(n), psc: new Int32Array(n),
  };
  rows.forEach((r, i) => { for (const k of Object.keys(out)) out[k][i] = r[k]; });
  log(`RÚIAN: ${n} address points (${skipped} without coordinates skipped), ${streets.length} streets, ${momc.size} MOMC`);
  return { addr: out, streets, parts, momc: [...momc.values()], source: src.name, skipped };
}

/** Czech postal-style label, e.g. "Kateřinská 487/18, Nové Město, Praha 2". */
export function addressLabel(a, i, strings) {
  const street = a.street[i] >= 0 ? strings.streets[a.street[i]] : null;
  const part = strings.parts[a.part[i]];
  const cp = a.ev[i] ? `č. ev. ${a.cp[i]}` : String(a.cp[i]);
  const co = a.co[i] ? `${a.co[i]}${a.coChar[i] ? String.fromCharCode(a.coChar[i]) : ''}` : '';
  const num = co ? `${cp}/${co}` : cp;
  const head = street ? `${street} ${num}` : `${part} ${num}`;
  const momc = strings.momcName(a.momc[i]);
  return street ? `${head}, ${part}, ${momc}` : `${head}, ${momc}`;
}
