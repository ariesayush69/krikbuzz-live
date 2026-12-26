/**
 * Generate PWA icons (red cricket ball + seams on pitch green) at build time.
 * Dependency-free: pure JS PNG encoder (zlib deflate + CRC32), per-pixel drawing.
 * Icons are generated, never committed (binary files cannot go through the
 * GitHub snapshot push). Run: node scripts/generate-icons.mjs [outDir]
 * Default outDir: src/client/public/icons (Vite copies it to dist/client/icons).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const BG = [6, 40, 28];        // pitch green #06281c
const BALL = [185, 28, 28];    // ball red
const SEAM = [245, 240, 225];  // cream
const AMBER = [245, 183, 49];  // floodlight amber

// --- PNG encoder -----------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** rgb: Uint8Array of size*size*3. Returns PNG Buffer (8-bit RGB). */
function encodePng(size, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 3)] = 0; // filter: none
    raw.set(rgb.subarray(y * size * 3, (y + 1) * size * 3), y * (1 + size * 3) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Drawing ---------------------------------------------------------------
const blend = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function drawIcon(size, maskable = false) {
  const rgb = new Uint8Array(size * size * 3);
  const cx = size / 2, cy = size / 2;
  const pad = size * (maskable ? 0.20 : 0.10);
  const r = (size - 2 * pad) / 2;
  const seamHalf = Math.max(1, size / 128);          // seam line half-width
  const stitchHalfW = size * 0.035;                  // stitch half-length (x)
  const stitchHalfH = Math.max(1, size / 192);       // stitch half-thickness (y)
  const stitchEvery = size / 10;                     // stitch spacing along y
  const dotR = size * 0.045, dotX = size * 0.80, dotY = size * 0.20;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;
      let col = BG;
      // Ball (anti-aliased edge)
      const dBall = Math.hypot(px - cx, py - cy);
      const ballT = clamp01(r - dBall + 0.5);
      if (ballT > 0) {
        col = blend(col, BALL, ballT);
        // Two curved seams: x = cx ± r*0.45*cos(t*pi/2), t = (py-cy)/(0.92r)
        const t = (py - cy) / (r * 0.92);
        if (Math.abs(t) <= 1) {
          for (const sign of [-1, 1]) {
            const seamX = cx + sign * r * 0.45 * Math.cos((t * Math.PI) / 2);
            const dx = Math.abs(px - seamX);
            const seamT = clamp01(seamHalf - dx + 0.5);
            if (seamT > 0) col = blend(col, SEAM, seamT * ballT);
            // Stitches: short horizontal ticks crossing the seam
            const phase = ((py - cy) % stitchEvery + stitchEvery) % stitchEvery;
            if (dx <= stitchHalfW && Math.abs(phase - stitchEvery / 2) <= stitchHalfH) {
              col = blend(col, SEAM, ballT);
            }
          }
        }
      }
      // Amber floodlight dot, top-right (anti-aliased)
      const dDot = Math.hypot(px - dotX, py - dotY);
      const dotT = clamp01(dotR - dDot + 0.5);
      if (dotT > 0) col = blend(col, AMBER, dotT);
      const i = (y * size + x) * 3;
      rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
    }
  }
  return encodePng(size, rgb);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(here, '..', 'src', 'client', 'public', 'icons');
fs.mkdirSync(outDir, { recursive: true });
const icons = [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['maskable-512.png', 512, true],
  ['apple-touch-icon.png', 180, false],
];
for (const [name, size, maskable] of icons) {
  const png = drawIcon(size, maskable);
  fs.writeFileSync(path.join(outDir, name), png);
  console.log(`icon ${name} ${size}x${size} ${png.length} bytes`);
}
console.log('icons written to', outDir);
