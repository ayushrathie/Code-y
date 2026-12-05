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
  const scale = size / 1024;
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

  const margin = 76 * scale;
  const radius = 210 * scale;
  const minC = margin + radius;
  const maxC = size - margin - radius;
  const half = size * 0.5;

  // Pitch-black obsidian backdrop with subtle radial sparkling #66EE00 energy and crisp neon rim
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.max(minC, Math.min(maxC, x));
      const cy = Math.max(minC, Math.min(maxC, y));
      const d = Math.hypot(x - cx, y - cy);
      if (d <= radius + 1.5) {
        const aa = Math.max(0, Math.min(1, radius + 1 - d));
        const radial = Math.max(0, 1 - Math.hypot(x - half, y - half * 0.92) / (size * 0.48));
        const bgR = Math.round(2 + radial * 10);
        const bgG = Math.round(3 + radial * 24);
        const bgB = Math.round(2 + radial * 4);
        blendPixel(x, y, bgR, bgG, bgB, Math.round(aa * 255));

        // Inner sparkling #66EE00 rim glow
        const edgeDist = radius - d;
        if (edgeDist >= 0 && edgeDist <= 20 * scale) {
          const ringAlpha = Math.max(0, 1 - Math.abs(edgeDist - 7 * scale) / (10 * scale));
          blendPixel(x, y, 102, 238, 0, Math.round(ringAlpha * 175 * aa));
        }
      }
    }
  }

  function drawGlowSegment(x1, y1, x2, y2, thickness, r, g, b, glowSize = 40) {
    const sx1 = x1 * scale;
    const sy1 = y1 * scale;
    const sx2 = x2 * scale;
    const sy2 = y2 * scale;
    const st = Math.max(1.2, thickness * scale);
    const sg = glowSize * scale;
    const pad = Math.ceil(st + sg + 4);
    const xMin = Math.max(0, Math.floor(Math.min(sx1, sx2) - pad));
    const xMax = Math.min(size - 1, Math.ceil(Math.max(sx1, sx2) + pad));
    const yMin = Math.max(0, Math.floor(Math.min(sy1, sy2) - pad));
    const yMax = Math.min(size - 1, Math.ceil(Math.max(sy1, sy2) + pad));

    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        const dist = distToSegment(x, y, sx1, sy1, sx2, sy2);
        if (dist <= st + sg) {
          if (dist > st) {
            const gAlpha = Math.pow(1 - (dist - st) / sg, 2.2) * 110;
            blendPixel(x, y, 102, 238, 0, Math.round(gAlpha));
          } else {
            const aa = Math.max(0, Math.min(1, st + 1 - dist));
            blendPixel(x, y, r, g, b, Math.round(aa * 255));
          }
        }
      }
    }
  }

  // Flagship bold "Y" monogram in luminous #66EE00 with crisp specular highlight core
  drawGlowSegment(275, 270, 512, 535, 58, 102, 238, 0, 54);
  drawGlowSegment(749, 270, 512, 535, 58, 102, 238, 0, 54);
  drawGlowSegment(512, 535, 512, 775, 58, 102, 238, 0, 54);

  // Sparkling highlight core inside the Y strokes
  drawGlowSegment(275, 270, 512, 535, 20, 215, 255, 175, 10);
  drawGlowSegment(749, 270, 512, 535, 20, 215, 255, 175, 10);
  drawGlowSegment(512, 535, 512, 775, 20, 215, 255, 175, 10);

  // Subtle code-bracket accents flanking the Y in bright lime
  drawGlowSegment(215, 445, 165, 512, 22, 163, 255, 77, 18);
  drawGlowSegment(165, 512, 215, 579, 22, 163, 255, 77, 18);
  drawGlowSegment(809, 445, 859, 512, 22, 163, 255, 77, 18);
  drawGlowSegment(859, 512, 809, 579, 22, 163, 255, 77, 18);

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
