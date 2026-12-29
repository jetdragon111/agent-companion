import zlib from "node:zlib";

export const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a non-interlaced 8-bit RGBA PNG buffer into `{ width, height, rgba }`.
 * Returns `null` if the buffer is invalid or uses an unsupported color type/interlacing.
 */
export function decodeRgbaPng(buf) {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return null;

    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    return null;
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) return null;

  const rgba = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;

    if (filter === 0) {
      rgba.set(raw.subarray(srcOff, srcOff + stride), dstOff);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[dstOff + i - bpp] : 0;
        rgba[dstOff + i] = (raw[srcOff + i] + a) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) {
        const b = y > 0 ? rgba[prevOff + i] : 0;
        rgba[dstOff + i] = (raw[srcOff + i] + b) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[dstOff + i - bpp] : 0;
        const b = y > 0 ? rgba[prevOff + i] : 0;
        rgba[dstOff + i] = (raw[srcOff + i] + ((a + b) >>> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[dstOff + i - bpp] : 0;
        const b = y > 0 ? rgba[prevOff + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[prevOff + i - bpp] : 0;
        rgba[dstOff + i] = (raw[srcOff + i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      return null;
    }
  }
  return { width, height, rgba };
}
