import { deflate } from 'node:zlib';
import { promisify } from 'node:util';
import type { StatsDataset } from './dataset.js';

const compress = promisify(deflate);
// Small fixed raster alphabet keeps chart rendering local, dependency-free and bounded.
const FONT: Record<string, string> = {
  '0': '111101101101111',
  '1': '010110010010111',
  '2': '111001111100111',
  '3': '111001111001111',
  '4': '101101111001001',
  '5': '111100111001111',
  '6': '111100111101111',
  '7': '111001010010010',
  '8': '111101111101111',
  '9': '111101111001111',
  A: '010101111101101',
  B: '110101110101110',
  C: '111100100100111',
  D: '110101101101110',
  E: '111100110100111',
  F: '111100110100100',
  G: '111100101101111',
  H: '101101111101101',
  I: '111010010010111',
  J: '001001001101111',
  K: '101101110101101',
  L: '100100100100111',
  M: '101111111101101',
  N: '101111111111101',
  O: '111101101101111',
  P: '111101111100100',
  Q: '111101101111001',
  R: '110101110101101',
  S: '111100111001111',
  T: '111010010010010',
  U: '101101101101111',
  V: '101101101101010',
  W: '101101111111101',
  X: '101101010101101',
  Y: '101101010010010',
  Z: '111001010100111',
  '-': '000000111000000',
  ':': '000010000010000',
};
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(name: string, data: Buffer): Buffer {
  const type = Buffer.from(name, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, checksum]);
}

/** PNG with numbered bars; the Discord legend and JSON attachment provide full labels. */
export async function renderStatsChart(dataset: StatsDataset): Promise<Buffer> {
  if (
    dataset.chartRows.length > 20 ||
    dataset.chartRows.some((row) => !Number.isSafeInteger(row.count) || row.count < 0)
  )
    throw new Error('Invalid chart data');
  const width = 960;
  const height = 130 + Math.max(dataset.chartRows.length, 1) * 34;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  const rect = (x: number, y: number, w: number, h: number, color: readonly number[]) => {
    for (let py = Math.max(0, y); py < Math.min(height, y + h); py++) {
      for (let px = Math.max(0, x); px < Math.min(width, x + w); px++) {
        const offset = py * stride + 1 + px * 3;
        pixels[offset] = color[0]!;
        pixels[offset + 1] = color[1]!;
        pixels[offset + 2] = color[2]!;
      }
    }
  };
  const ink = [224, 233, 245];
  const text = (value: string, x: number, y: number, scale = 2) => {
    for (const char of value.toUpperCase()) {
      const glyph = FONT[char];
      if (glyph)
        for (let i = 0; i < 15; i++)
          if (glyph[i] === '1')
            rect(x + (i % 3) * scale, y + Math.floor(i / 3) * scale, scale, scale, ink);
      x += scale * 4;
    }
  };
  rect(0, 0, width, height, [18, 28, 44]);
  text('ADMIN ACTIONS', 28, 24, 3);
  text(`TOTAL: ${dataset.total}`, 550, 26);
  text('GROUP', 20, 62);
  text('COUNT', 770, 62);
  const max = Math.max(1, ...dataset.chartRows.map((row) => row.count));
  for (let grid = 0; grid <= 4; grid++)
    rect(90 + grid * 160, 82, 1, Math.max(dataset.chartRows.length, 1) * 34, [41, 55, 75]);
  dataset.chartRows.forEach((row, index) => {
    const y = 85 + index * 34;
    text(String(index + 1), 28, y + 7);
    rect(
      90,
      y,
      Math.round((row.count / max) * 640),
      23,
      index % 2 ? [61, 176, 184] : [98, 153, 245],
    );
    text(String(row.count), 770, y + 7);
  });
  if (!dataset.chartRows.length) text('NO MATCHING ACTIONS', 120, 94);
  text('0', 90, height - 26);
  text(String(max), 700, height - 26);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', await compress(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
