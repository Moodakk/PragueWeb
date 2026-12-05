import fs from 'node:fs';
import path from 'node:path';

const TYPES = {
  Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
};
const MAGIC = 0x3142434d; // "MCB1"

/** Writes typed arrays + JSON metadata into one binary file (atomic rename). */
export function saveBin(file, arrays, meta = {}) {
  const list = Object.entries(arrays);
  const entries = [];
  let offset = 0;
  for (const [name, arr] of list) {
    const type = arr.constructor.name;
    if (!TYPES[type]) throw new Error(`Unsupported array type for ${name}: ${type}`);
    offset = Math.ceil(offset / 8) * 8;
    entries.push({ name, type, offset, length: arr.length });
    offset += arr.byteLength;
  }
  const headerBuf = Buffer.from(JSON.stringify({ meta, arrays: entries }), 'utf8');
  const dataStart = Math.ceil((8 + headerBuf.length) / 8) * 8;
  const out = Buffer.alloc(dataStart + offset);
  out.writeUInt32LE(MAGIC, 0);
  out.writeUInt32LE(headerBuf.length, 4);
  headerBuf.copy(out, 8);
  list.forEach(([, arr], i) => {
    Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(out, dataStart + entries[i].offset);
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, file);
}

export function loadBin(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32LE(0) !== MAGIC) throw new Error(`Bad binary file: ${file}`);
  const headLen = buf.readUInt32LE(4);
  const header = JSON.parse(buf.subarray(8, 8 + headLen).toString('utf8'));
  const dataStart = Math.ceil((8 + headLen) / 8) * 8;
  let ab = buf.buffer;
  let base = buf.byteOffset + dataStart;
  if (base % 8 !== 0) {
    const copy = new Uint8Array(buf.length - dataStart);
    copy.set(buf.subarray(dataStart));
    ab = copy.buffer;
    base = 0;
  }
  const arrays = {};
  for (const e of header.arrays) arrays[e.name] = new TYPES[e.type](ab, base + e.offset, e.length);
  return { meta: header.meta, ...arrays };
}

export function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

export function loadJson(file, fallback = undefined) {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing file: ${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Growable typed array. */
export class Grow {
  constructor(Type, initial = 1024) {
    this.Type = Type;
    this.arr = new Type(Math.max(4, initial));
    this.length = 0;
  }
  push(v) {
    if (this.length === this.arr.length) this.reserve(this.length + 1);
    this.arr[this.length++] = v;
  }
  reserve(min) {
    if (min <= this.arr.length) return;
    let n = this.arr.length * 2;
    while (n < min) n *= 2;
    const next = new this.Type(n);
    next.set(this.arr.subarray(0, this.length));
    this.arr = next;
  }
  toArray() { return this.arr.slice(0, this.length); }
}
