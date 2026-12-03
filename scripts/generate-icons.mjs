import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '..', 'assets');

// Precomputed CRC32 table for PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function blendPixel(buf, idx, r, g, b, alpha) {
  if (alpha <= 0) return;
  const a = clamp(alpha, 0, 1);
  const srcA = buf[idx + 3] / 255;
  const outA = a + srcA * (1 - a);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * a + buf[idx] * srcA * (1 - a)) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1] * srcA * (1 - a)) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2] * srcA * (1 - a)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = clamp((pax * bax + pay * bay) / denom, 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;
  const aa = 1.2 / s;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      // Normalized coords in [0, 1]
      const u = (x + 0.5) / s;
      const v = (y + 0.5) / s;
      const idx = (y * s + x) * 4;

      // Background rounded square badge
      const bgDist = sdRoundedRect(u, v, 0.5, 0.5, 0.44, 0.44, 0.22);
      const bgAlpha = 1 - smoothstep(-aa, aa, bgDist);
      if (bgAlpha > 0) {
        // Indigo -> Vivid Blue -> Violet subtle diagonal gradient
        const t = clamp(u * 0.55 + v * 0.55, 0, 1);
        const r = Math.round(67 + (59 - 67) * (1 - t) + (109 - 67) * t);
        const g = Math.round(97 + (130 - 97) * (1 - t) + (74 - 97) * t);
        const b = Math.round(238 + (246 - 238) * (1 - t) + (242 - 238) * t);
        blendPixel(rgba, idx, r, g, b, bgAlpha);
      }

      // Inner white envelope outline/fill
      const envDist = sdRoundedRect(u, v, 0.48, 0.54, 0.26, 0.18, 0.045);
      const envFill = 1 - smoothstep(-aa, aa, envDist);
      if (envFill > 0) {
        blendPixel(rgba, idx, 255, 255, 255, envFill * 0.96);
      }

      // Envelope V flap cutout in indigo
      const strokeW = Math.max(0.024, 1.4 / s);
      const flap1 = sdSegment(u, v, 0.25, 0.40, 0.48, 0.57);
      const flap2 = sdSegment(u, v, 0.48, 0.57, 0.71, 0.40);
      const flapDist = Math.min(flap1, flap2) - strokeW;
      const flapAlpha = 1 - smoothstep(-aa, aa, flapDist);
      if (flapAlpha > 0 && envFill > 0.2) {
        blendPixel(rgba, idx, 79, 70, 229, flapAlpha * 0.95);
      }

      // AI 4-point sparkle in top-right corner
      const sx = 0.75;
      const sy = 0.26;
      const dx = Math.abs(u - sx);
      const dy = Math.abs(v - sy);
      // Star shape using L0.55 norm
      const starR = 0.135;
      const starMetric = Math.pow(Math.pow(dx / starR, 0.65) + Math.pow(dy / starR, 0.65), 1 / 0.65);
      const starAlpha = 1 - smoothstep(1 - aa * 6, 1 + aa * 6, starMetric);
      if (starAlpha > 0) {
        blendPixel(rgba, idx, 253, 224, 71, starAlpha);
      }
    }
  }

  return encodePNG(size, size, rgba);
}

fs.mkdirSync(assetsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const png = renderIcon(size);
  const outPath = path.join(assetsDir, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
