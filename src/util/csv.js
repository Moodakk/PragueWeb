import fs from 'node:fs';

/** Parses one CSV line (RFC 4180 quoting). */
export function parseCsvLine(line, delim = ',') {
  if (line.indexOf('"') === -1) return line.split(delim);
  const out = [];
  const n = line.length;
  let i = 0;
  while (i <= n) {
    if (line.charCodeAt(i) === 34) {
      let s = '';
      i++;
      while (i < n) {
        const c = line.charCodeAt(i);
        if (c === 34) {
          if (line.charCodeAt(i + 1) === 34) { s += '"'; i += 2; } else { i++; break; }
        } else { s += line[i]; i++; }
      }
      out.push(s);
      while (i < n && line[i] !== delim) i++;
      i++;
    } else {
      let j = line.indexOf(delim, i);
      if (j === -1) j = n;
      out.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return out;
}

function countQuotes(s) {
  let c = 0;
  for (let i = s.indexOf('"'); i !== -1; i = s.indexOf('"', i + 1)) c++;
  return c;
}

/**
 * Streams a CSV source and calls onRow(fields, header) for each data row.
 * header is a Map name -> column index. Handles BOM, CRLF and quoted newlines.
 */
export async function readCsv(source, { delimiter = ',', encoding = 'utf-8' } = {}, onRow) {
  const stream = typeof source === 'string' ? fs.createReadStream(source) : source;
  const decoder = new TextDecoder(encoding);
  let header = null;
  let rest = '';
  let pending = '';
  const handleLine = (raw) => {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (pending) { line = pending + '\n' + line; pending = ''; }
    if (line.indexOf('"') !== -1 && countQuotes(line) % 2 === 1) { pending = line; return; }
    if (header === null) {
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
      const names = parseCsvLine(line, delimiter);
      header = new Map(names.map((n, i) => [n.trim(), i]));
      return;
    }
    if (line.length === 0) return;
    onRow(parseCsvLine(line, delimiter), header);
  };
  for await (const chunk of stream) {
    const text = rest + decoder.decode(chunk, { stream: true });
    let start = 0;
    let idx;
    while ((idx = text.indexOf('\n', start)) !== -1) {
      handleLine(text.slice(start, idx));
      start = idx + 1;
    }
    rest = text.slice(start);
  }
  rest += decoder.decode();
  if (rest.length) handleLine(rest);
  if (pending) onRow(parseCsvLine(pending, delimiter), header);
  return header;
}

/** Quotes a value for CSV output. */
export function csvCell(value, delim = ';') {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}
