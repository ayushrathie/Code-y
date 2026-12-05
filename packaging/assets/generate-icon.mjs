import fs from 'node:fs';
import zlib from 'node:zlib';

const outPath = process.argv[2];
if (!outPath) {
  console.error('Usage: node generate-icon.mjs <output.icns|output.png>');
  process.exit(1);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const pixels = Buffer.alloc(size * size * 4);

  function blendPixel(x, y, r, g, b, a) {
    if (x < 0 || x >= size || y < 0 || y >= size || a <= 0) return;
    const idx = (y * size + x) * 4;
    const alpha = Math.min(255, a) / 255;
    const inv = 1 - alpha;
    pixels[idx] = Math.round(pixels[idx] * inv + r * alpha);
    pixels[idx + 1] = Math.round(pixels[idx + 1] * inv + g * alpha);
    pixels[idx + 2] = Math.round(pixels[idx + 2] * inv + b * alpha);
    pixels[idx + 3] = Math.min(255, Math.round(pixels[idx + 3] + a * (1 - pixels[idx + 3] / 255)));
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  // Exact geometry matching HomeViewProvider's 36x36 emblem (scaled up with outer squircle margin)
  const pad = size * 0.075;
  const boxSize = size - pad * 2;
  const radius = boxSize * (18 / 68);
  const minC = pad + radius;
  const maxC = size - pad - radius;
  const borderWidth = Math.max(1.8, size * 0.022);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.max(minC, Math.min(maxC, x));
      const cy = Math.max(minC, Math.min(maxC, y));
      const d = Math.hypot(x - cx, y - cy);

      // Soft outer green aura matching Home screen box-shadow: 0 0 28px rgba(102, 238, 0, 0.22)
      if (d > radius && d <= radius + pad * 0.9) {
        const glow = Math.pow(1 - (d - radius) / (pad * 0.9), 2) * 85;
        blendPixel(x, y, 102, 238, 0, Math.round(glow));
      }

      if (d <= radius + 1.2) {
        const aa = Math.max(0, Math.min(1, radius + 1 - d));
        // Diagonal dark backdrop gradient #090e07 -> #020302
        const t = (x + y) / (2 * size);
        const bgR = Math.round(9 - t * 7);
        const bgG = Math.round(14 - t * 11);
        const bgB = Math.round(7 - t * 5);
        blendPixel(x, y, bgR, bgG, bgB, Math.round(aa * 255));

        // Crisp 1px-equivalent green border rgba(102, 238, 0, 0.58)
        const edgeDist = radius - d;
        if (edgeDist >= 0 && edgeDist <= borderWidth + 1) {
          const borderAa = Math.max(0, Math.min(1, borderWidth + 0.6 - Math.abs(edgeDist - borderWidth * 0.5)));
          blendPixel(x, y, 102, 238, 0, Math.round(borderAa * 175 * aa));
        }
      }
    }
  }

  // Map 36x36 Home emblem viewBox centered inside the squircle
  const innerOrigin = pad + boxSize * 0.14;
  const innerSpan = boxSize * 0.72;
  const mapCoord = (v) => innerOrigin + (v / 36) * innerSpan;
  const strokeHalf = (3.4 / 36) * innerSpan * 0.55;

  function drawEmblemStroke(x1, y1, x2, y2, r, g, b) {
    const sx1 = mapCoord(x1);
    const sy1 = mapCoord(y1);
    const sx2 = mapCoord(x2);
    const sy2 = mapCoord(y2);
    const sg = strokeHalf * 1.4;
    const minX = Math.max(0, Math.floor(Math.min(sx1, sx2) - strokeHalf - sg - 3));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(sx1, sx2) + strokeHalf + sg + 3));
    const minY = Math.max(0, Math.floor(Math.min(sy1, sy2) - strokeHalf - sg - 3));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(sy1, sy2) + strokeHalf + sg + 3));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dist = distToSegment(x, y, sx1, sy1, sx2, sy2);
        if (dist <= strokeHalf + sg) {
          if (dist > strokeHalf) {
            const gAlpha = Math.pow(1 - (dist - strokeHalf) / sg, 2.2) * 55;
            blendPixel(x, y, 102, 238, 0, Math.round(gAlpha));
          } else {
            const aa = Math.max(0, Math.min(1, strokeHalf + 1 - dist));
            blendPixel(x, y, r, g, b, Math.round(aa * 255));
          }
        }
      }
    }
  }

  // Exact paths from homeViewProvider.ts:
  // Upper V: (9.5, 9) -> (18, 18.8) -> (26.5, 9) in #66EE00
  drawEmblemStroke(9.5, 9, 18, 18.8, 102, 238, 0);
  drawEmblemStroke(26.5, 9, 18, 18.8, 102, 238, 0);
  // Lower stem: (18, 18.8) -> (18, 28) in #B4FF70
  drawEmblemStroke(18, 18.8, 18, 28, 180, 255, 112);

  const rawRows = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    rawRows[rowStart] = 0;
    pixels.copy(rawRows, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(rawRows, { level: 6 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

if (outPath.endsWith('.png')) {
  const png = renderIconPng(256);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
  process.exit(0);
}

// Pack modern PNG-backed Apple ICNS chunks
const entries = [
  { type: 'ic07', size: 128 },  // 128x128
  { type: 'ic08', size: 256 },  // 256x256
  { type: 'ic09', size: 512 },  // 512x512
  { type: 'ic10', size: 1024 }, // 1024x1024 (512@2x)
];

const chunks = entries.map(({ type, size }) => {
  const png = renderIconPng(size);
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, 'ascii');
  header.writeUInt32BE(png.length + 8, 4);
  return Buffer.concat([header, png]);
});

const totalBodyLen = chunks.reduce((sum, c) => sum + c.length, 0);
const icnsHeader = Buffer.alloc(8);
icnsHeader.write('icns', 0, 4, 'ascii');
icnsHeader.writeUInt32BE(8 + totalBodyLen, 4);

fs.writeFileSync(outPath, Buffer.concat([icnsHeader, ...chunks]));
console.log(`Generated ${outPath} (${8 + totalBodyLen} bytes)`);
