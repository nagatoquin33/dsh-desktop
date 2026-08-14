'use strict';

// 生成一个 256x256 PNG 图标（深色底 + 青色圆 + 白色 D），无需任何外部依赖。

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;

function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(rgba, w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  const stride = 1 + w * 4;
  const raw = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function lerp(a, b, t) { return a + (b - a) * t; }
function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

function draw() {
  const buf = Buffer.alloc(SIZE * SIZE * 4);
  const cx = 128;
  const cy = 128;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      // 背景：深色纵向渐变
      const t = y / SIZE;
      let r = lerp(11, 30, t);
      let g = lerp(18, 41, t);
      let b = lerp(32, 59, t);

      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= 76) {
        // 圆形：青色渐变
        const ct = clamp((dy + 76) / 152, 0, 1);
        r = lerp(34, 14, ct);
        g = lerp(211, 165, ct);
        b = lerp(238, 233, ct);
        // 白色 "D" 字形
        const inBar = x >= 100 && x <= 120 && y >= 84 && y <= 172;
        const inBowl = x >= 120 && x <= 166 &&
          (x - 120) * (x - 120) + (y - 128) * (y - 128) <= 44 * 44 &&
          y >= 84 && y <= 172;
        if (inBar || inBowl) { r = 255; g = 255; b = 255; }
      }

      const i = (y * SIZE + x) * 4;
      buf[i] = clamp(Math.round(r), 0, 255);
      buf[i + 1] = clamp(Math.round(g), 0, 255);
      buf[i + 2] = clamp(Math.round(b), 0, 255);
      buf[i + 3] = 255;
    }
  }
  return buf;
}

const out = path.join(__dirname, '..', 'assets', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, encodePng(draw(), SIZE, SIZE));
console.log('icon written:', out);
