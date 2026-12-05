// Icon of the Windows app: the commute map in miniature. Travel-time tiles in the colours of the map legend surround
// the clinic marker, on the dark board colour of the app header. Every size gets its own pixel-snapped layout so the
// small icons stay crisp: 3 × 3 tiles up to 24 px (the header mark of the page), 5 × 5 up to 48 px, 7 × 7 above.
import zlib from 'node:zlib';

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const RAMP = ['#1a9850', '#66bd63', '#a6d96a', '#fee08b', '#fdae61', '#f46d43', '#d73027'].map(hex);
const MARK = ['#66bd63', '#1a9850', '#a6d96a', '#1a9850', null, '#66bd63', '#fee08b', '#66bd63', '#fdae61'].map((h) => h && hex(h));
const ACCENT = hex('#b3124e');
const WHITE = [255, 255, 255];
const BOARD = [hex('#1c2430'), hex('#0d1218')];
const RIM = [hex('#3d4a5c'), hex('#202833')];
export const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

const mix = (a, b, f) => { const q = Math.min(1, Math.max(0, f)); return a.map((v, i) => v + (b[i] - v) * q); };
const circle = (cx, cy, r) => (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
function roundRect(x0, y0, x1, y1, r) {
  return (x, y) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const dx = Math.max(x0 + r - x, 0, x - (x1 - r)); const dy = Math.max(y0 + r - y, 0, y - (y1 - r));
    return dx * dx + dy * dy <= r * r;
  };
}

/** Whole-pixel tile size, gap and margin for an n × n grid on the plate (padding S/16 like Windows app icons). */
function layout(S) {
  const n = S <= 24 ? 3 : S <= 48 ? 5 : 7;
  const P = S <= 16 ? 0 : Math.floor(S / 16);
  const Q = S - 2 * P;
  let best = null;
  for (let g = 1; g <= Math.max(1, Q / 8); g++) {
    for (let t = g; n * t + (n - 1) * g + 2 <= Q; t++) {
      const m = (Q - n * t - (n - 1) * g) / 2;
      const score = (4 * Math.abs(m - 0.1 * Q)) / Q + 0.5 * Math.abs(Math.log(t / g / 5)) + (Number.isInteger(m) ? 0 : 0.15);
      if (!best || score < best.score) best = { n, P, Q, t, g, left: P + Math.floor(m), score };
    }
  }
  return best;
}

// A plausible commute pattern: quick next to the clinic and along the lines through it, slower towards the south-east.
function bucket(dx, dy, k) {
  const h = Math.sin(dx * 12.9898 + dy * 78.233) * 43758.5453;
  const noise = (h - Math.floor(h) - 0.5) * 0.12;
  const v = (Math.hypot(dx, dy) / k) * (dx === 0 || dy === 0 ? 0.85 : 1) + ((0.6 * dy + 0.4 * dx) / k) * 0.25 + noise;
  return Math.max(0, Math.min(RAMP.length - 1, Math.floor((v - 0.15) * 5)));
}

/** RGBA pixels (straight alpha) of the S × S icon, anti-aliased by supersampling. */
export function renderIcon(S) {
  const { n, P, Q, t, g, left } = layout(S);
  const k = (n - 1) / 2;
  const at = (i) => left + i * (t + g);
  const board = (x, y) => mix(BOARD[0], BOARD[1], (y - P) / Q);
  // A faint lighter rim keeps the plate's edge visible on dark wallpapers.
  const w = S >= 32 ? Math.max(1, S / 96) : 0;
  const shapes = [
    { hit: roundRect(P, P, S - P, S - P, Q * 0.2), colour: (x, y) => mix(RIM[0], RIM[1], (y - P) / Q) },
    { hit: roundRect(P + w, P + w, S - P - w, S - P - w, Q * 0.2 - w), colour: board },
  ];
  const tr = t < 8 ? Math.min(0.5, t * 0.12) : t * 0.16;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const dx = i - k; const dy = j - k;
      if ((dx === 0 && dy === 0) || (n > 3 && dx * dx + dy * dy > (k + 0.26) ** 2)) continue;
      const c = n === 3 ? MARK[j * 3 + i] : RAMP[bucket(dx, dy, k)];
      shapes.push({ hit: roundRect(at(i), at(j), at(i) + t, at(j) + t, tr), colour: () => c });
    }
  }
  const a = at(k); const c = a + t / 2;
  if (t >= 8) {
    // The map marker of the clinic: white ring, accent dot, white square; a cut-out in the board colour lifts it off the tiles.
    const h = t * 0.21;
    shapes.push({ hit: circle(c, c, t * 0.84), colour: board });
    shapes.push({ hit: circle(c, c, t * 0.75), colour: () => WHITE });
    shapes.push({ hit: circle(c, c, t * 0.6), colour: () => ACCENT });
    shapes.push({ hit: roundRect(c - h, c - h, c + h, c + h, h * 0.4), colour: () => WHITE });
  } else {
    const b = Math.max(1, Math.round(t * 0.3));
    shapes.push({ hit: roundRect(a, a, a + t, a + t, tr), colour: () => ACCENT });
    shapes.push({ hit: roundRect(a + b, a + b, a + t - b, a + t - b, 0), colour: () => WHITE });
  }
  const ss = S <= 48 ? 6 : 4;
  const out = Buffer.alloc(S * S * 4);
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let r = 0; let gr = 0; let b = 0; let hits = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = px + (sx + 0.5) / ss; const y = py + (sy + 0.5) / ss;
          for (let s = shapes.length - 1; s >= 0; s--) {
            if (!shapes[s].hit(x, y)) continue;
            const col = shapes[s].colour(x, y);
            r += col[0]; gr += col[1]; b += col[2]; hits++;
            break;
          }
        }
      }
      if (hits) out.set([Math.round(r / hits), Math.round(gr / hits), Math.round(b / hits), Math.round((255 * hits) / (ss * ss))], (py * S + px) * 4);
    }
  }
  return out;
}

export function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Multi-size .ico (PNG-compressed entries, Windows Vista and newer). */
export function icoFile(sizes = ICON_SIZES) {
  const images = sizes.map((size) => ({ size, data: encodePng(size, size, renderIcon(size)) }));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const o = 6 + 16 * i;
    head[o] = size >= 256 ? 0 : size; head[o + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(data.length, o + 8); head.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

/** Contact sheet for checking the design: every size on a light and a dark desktop, small sizes magnified 6×. */
export function iconPreview() {
  const W = 900; const row = 16 + 256; const H = row * 2 + 16 + 6 * 48 + 16;
  const img = Buffer.alloc(W * H * 4);
  const fill = (y0, y1, c) => { for (let i = y0 * W; i < y1 * W; i++) img.set([...c, 255], i * 4); };
  const put = (src, S, x0, y0, z = 1) => {
    for (let y = 0; y < S * z; y++) {
      for (let x = 0; x < S * z; x++) {
        const si = (Math.floor(y / z) * S + Math.floor(x / z)) * 4; const al = src[si + 3] / 255; const di = ((y0 + y) * W + x0 + x) * 4;
        for (let ch = 0; ch < 3; ch++) img[di + ch] = Math.round(src[si + ch] * al + img[di + ch] * (1 - al));
      }
    }
  };
  fill(0, row + 8, [243, 243, 243]); fill(row + 8, row * 2 + 8, [32, 32, 32]); fill(row * 2 + 8, H, [243, 243, 243]);
  let x = 16;
  for (const S of [256, 128, 96, 64, 48, 40, 32, 24, 20, 16]) {
    const px = renderIcon(S);
    put(px, S, x, row - S); put(px, S, x, row * 2 - S); x += S + 12;
  }
  x = 16;
  for (const S of [16, 24, 32, 48]) { put(renderIcon(S), S, x, row * 2 + 16, 6); x += S * 6 + 16; }
  return encodePng(W, H, img);
}
