#!/usr/bin/env node
/**
 * stage_frontend.mjs — Zero-dependency Node.js stager that copies runtime viewer
 * and tight-bbox-cropped layer PNGs into `dist/` for Tauri v2 `frontendDist` bundling.
 *
 * Canonical `assets/characters/<id>/` manifests & layers remain untouched;
 * staged `dist/assets/characters/<id>/manifest.json` records `cropRect: [x, y, w, h]` per layer so
 * `viewer/engine.js` uploads only opaque bounding boxes (~22 MB VRAM vs ~393 MB)
 * while keeping all rigging math and mask projections anchored to 1752x2336 space.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const DIST = path.join(ROOT, "dist");
const VIEWER_SRC = path.join(ROOT, "viewer");
const ASSETS_SRC = path.join(ROOT, "assets");

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed CRC32 table for PNG chunk writing
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = data.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(type, 4, 4, "ascii");
  if (len > 0) data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + len)), 8 + len);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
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

  // Only handle non-interlaced 8-bit RGBA PNGs (standard layer format)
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

function encodeRgbaPng(rgba, width, height, fast = false) {
  const bpp = 4;
  const stride = width * bpp;
  const filtered = Buffer.allocUnsafe((stride + 1) * height);

  if (fast) {
    // Fast path when oxipng will re-filter & recompress immediately afterward
    for (let y = 0; y < height; y++) {
      const srcOff = y * stride;
      const dstOff = y * (stride + 1);
      filtered[dstOff] = 0;
      filtered.set(rgba.subarray(srcOff, srcOff + stride), dstOff + 1);
    }
  } else {
    const c0 = Buffer.allocUnsafe(stride);
    const c1 = Buffer.allocUnsafe(stride);
    const c2 = Buffer.allocUnsafe(stride);
    const c3 = Buffer.allocUnsafe(stride);
    const c4 = Buffer.allocUnsafe(stride);
    const candidates = [c0, c1, c2, c3, c4];

    // Adaptive per-row PNG filtering (None/Sub/Up/Avg/Paeth minimum sum-of-abs heuristic)
    // Hoisted per-filter loops avoid per-byte branches on y > 0, i >= 4, and filter mode.
    for (let y = 0; y < height; y++) {
      const srcOff = y * stride;
      const prevOff = (y - 1) * stride;
      const dstOff = y * (stride + 1);
      const hasPrev = y > 0;

      // Filter 0: None
      let s0 = 0;
      for (let i = 0; i < stride; i++) {
        const d = rgba[srcOff + i];
        c0[i] = d;
        s0 += d < 128 ? d : 256 - d;
      }
      let bestFilter = 0;
      let bestScore = s0;

      // Filter 1: Sub
      let s1 = 0;
      for (let i = 0; i < bpp && i < stride; i++) {
        const d = rgba[srcOff + i];
        c1[i] = d;
        s1 += d < 128 ? d : 256 - d;
      }
      for (let i = bpp; i < stride; i++) {
        const d = (rgba[srcOff + i] - rgba[srcOff + i - bpp]) & 0xff;
        c1[i] = d;
        s1 += d < 128 ? d : 256 - d;
      }
      if (s1 < bestScore) {
        bestScore = s1;
        bestFilter = 1;
      }

      if (hasPrev) {
        // Filter 2: Up
        let s2 = 0;
        for (let i = 0; i < stride; i++) {
          const d = (rgba[srcOff + i] - rgba[prevOff + i]) & 0xff;
          c2[i] = d;
          s2 += d < 128 ? d : 256 - d;
        }
        if (s2 < bestScore) {
          bestScore = s2;
          bestFilter = 2;
        }

        // Filter 3: Average
        let s3 = 0;
        for (let i = 0; i < bpp && i < stride; i++) {
          const d = (rgba[srcOff + i] - (rgba[prevOff + i] >>> 1)) & 0xff;
          c3[i] = d;
          s3 += d < 128 ? d : 256 - d;
        }
        for (let i = bpp; i < stride; i++) {
          const d = (rgba[srcOff + i] - ((rgba[srcOff + i - bpp] + rgba[prevOff + i]) >>> 1)) & 0xff;
          c3[i] = d;
          s3 += d < 128 ? d : 256 - d;
        }
        if (s3 < bestScore) {
          bestScore = s3;
          bestFilter = 3;
        }

        // Filter 4: Paeth
        let s4 = 0;
        for (let i = 0; i < bpp && i < stride; i++) {
          const d = (rgba[srcOff + i] - rgba[prevOff + i]) & 0xff;
          c4[i] = d;
          s4 += d < 128 ? d : 256 - d;
        }
        for (let i = bpp; i < stride; i++) {
          const a = rgba[srcOff + i - bpp];
          const b = rgba[prevOff + i];
          const c = rgba[prevOff + i - bpp];
          const d = (rgba[srcOff + i] - paeth(a, b, c)) & 0xff;
          c4[i] = d;
          s4 += d < 128 ? d : 256 - d;
        }
        if (s4 < bestScore) {
          bestScore = s4;
          bestFilter = 4;
        }
      }

      filtered[dstOff] = bestFilter;
      candidates[bestFilter].copy(filtered, dstOff + 1);
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(filtered, { level: fast ? 1 : 9 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function cropRgba(src, srcW, rx0, ry0, rw, rh) {
  const out = new Uint8Array(rw * rh * 4);
  for (let y = 0; y < rh; y++) {
    const sStart = ((ry0 + y) * srcW + rx0) * 4;
    out.set(src.subarray(sStart, sStart + rw * 4), y * rw * 4);
  }
  return out;
}

function computeLayerCropPad(def) {
  const id = def?.id || "";
  const noRim =
    Boolean(def?.emissive) ||
    Boolean(def?.clipMask) ||
    id === "eye_sclera_l" ||
    id === "eye_sclera_r" ||
    id === "jaw_lower" ||
    id === "mouth_inner";
  if (noRim) return 16;
  const isFace =
    id === "head_base" ||
    id === "brow_l" ||
    id === "brow_r" ||
    id === "dorsal_fin" ||
    id === "horns";
  return isFace ? 18 : 36;
}

function hasOxipng() {
  try {
    const res = spawnSync("oxipng", ["--version"], { stdio: "ignore" });
    return res.status === 0;
  } catch (_) {
    return false;
  }
}

function stageCharacterDir(srcDir, dstDir, manifestRel = "manifest.json", useOxipng = false) {
  const manifestPath = path.join(srcDir, manifestRel);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  const layersSrc = path.join(srcDir, "layers");
  const layersDst = path.join(dstDir, "layers");
  fs.mkdirSync(layersDst, { recursive: true });

  const layerDefById = new Map();
  const stageTargets = [];
  const seenFiles = new Set();

  for (const layer of manifest.layers || []) {
    if (!layer.file) continue;
    layerDefById.set(layer.id, layer);
    const name = path.basename(layer.file);
    const key = name.toLowerCase();
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      stageTargets.push({ name, def: layer, isVariant: false });
    }
  }
  for (const spec of Object.values(manifest.variants || {})) {
    for (const [layerId, relFile] of Object.entries(spec?.layers || {})) {
      if (typeof relFile !== "string" || !relFile.toLowerCase().endsWith(".png")) continue;
      const name = path.basename(relFile);
      const key = name.toLowerCase();
      if (!seenFiles.has(key)) {
        seenFiles.add(key);
        stageTargets.push({ name, def: layerDefById.get(layerId) || null, isVariant: true });
      }
    }
  }

  let copiedLayers = 0;
  let fullPixels = 0;
  let croppedPixels = 0;
  let fullBytes = 0;
  let croppedBytes = 0;

  for (const { name, def, isVariant } of stageTargets) {
    const srcPath = path.join(layersSrc, name);
    if (!fs.existsSync(srcPath)) {
      if (!isVariant) {
        throw new Error(`Missing manifest layer PNG: ${srcPath}`);
      }
      continue;
    }
    const dstPath = path.join(layersDst, name);
    const srcBuf = fs.readFileSync(srcPath);
    fullBytes += srcBuf.length;

    const decoded = def ? decodeRgbaPng(srcBuf) : null;

    if (decoded && decoded.width === manifest.canvas.width && decoded.height === manifest.canvas.height) {
      const { width, height, rgba } = decoded;
      fullPixels += width * height;

      let cropBox = null;
      if (isVariant && Array.isArray(def.cropRect) && def.cropRect.length === 4) {
        cropBox = def.cropRect;
      } else {
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < height; y++) {
          const rowOff = y * width * 4;
          for (let x = 0; x < width; x++) {
            if (rgba[rowOff + x * 4 + 3] > 0) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX >= minX && maxY >= minY) {
          if (Array.isArray(def.bbox) && def.bbox.length === 4) {
            minX = Math.min(minX, Math.floor(def.bbox[0]));
            minY = Math.min(minY, Math.floor(def.bbox[1]));
            maxX = Math.max(maxX, Math.ceil(def.bbox[2]));
            maxY = Math.max(maxY, Math.ceil(def.bbox[3]));
          }
          // Per-layer padding covers mesh pad (16px) + per-layer Ambient Rim radius (0px / 14px face / 34px body)
          const pad = computeLayerCropPad(def);
          const rx0 = Math.max(0, minX - pad);
          const ry0 = Math.max(0, minY - pad);
          const rx1 = Math.min(width, maxX + 1 + pad);
          const ry1 = Math.min(height, maxY + 1 + pad);
          cropBox = [rx0, ry0, Math.max(1, rx1 - rx0), Math.max(1, ry1 - ry0)];
        }
      }

      if (cropBox) {
        const [rx0, ry0, rw, rh] = cropBox;
        const croppedRgba = cropRgba(rgba, width, rx0, ry0, rw, rh);
        const outPng = encodeRgbaPng(croppedRgba, rw, rh, useOxipng);
        fs.writeFileSync(dstPath, outPng);
        if (!isVariant) {
          def.cropRect = [rx0, ry0, rw, rh];
        }
        croppedPixels += rw * rh;
        croppedBytes += outPng.length;
      } else {
        fs.writeFileSync(dstPath, srcBuf);
        croppedPixels += width * height;
        croppedBytes += srcBuf.length;
      }
    } else {
      fs.writeFileSync(dstPath, srcBuf);
      croppedBytes += srcBuf.length;
    }
    copiedLayers++;
  }

  let optimizedBytes = croppedBytes;
  if (useOxipng) {
    const pngPaths = fs
      .readdirSync(layersDst)
      .filter((n) => n.toLowerCase().endsWith(".png"))
      .map((n) => path.join(layersDst, n));
    if (pngPaths.length > 0) {
      const res = spawnSync("oxipng", ["-o", "4", "--strip", "safe", "--quiet", ...pngPaths], {
        stdio: "ignore",
      });
      if (res.status === 0) {
        optimizedBytes = pngPaths.reduce((acc, p) => acc + fs.statSync(p).size, 0);
      }
    }
  }

  fs.writeFileSync(
    path.join(dstDir, manifestRel),
    JSON.stringify(manifest) + "\n",
    "utf-8"
  );

  return {
    name: manifest.character || path.basename(srcDir),
    copiedLayers,
    fullPixels,
    croppedPixels,
    fullBytes,
    croppedBytes: optimizedBytes,
  };
}

fs.rmSync(DIST, { recursive: true, force: true });
const distViewer = path.join(DIST, "viewer");
const distAssets = path.join(DIST, "assets");
fs.mkdirSync(distViewer, { recursive: true });
fs.mkdirSync(distAssets, { recursive: true });

for (const name of fs.readdirSync(VIEWER_SRC)) {
  const src = path.join(VIEWER_SRC, name);
  const st = fs.statSync(src);
  if (st.isFile() && !name.endsWith(".bak")) {
    fs.copyFileSync(src, path.join(distViewer, name));
  } else if (st.isDirectory() && name === "fonts") {
    fs.cpSync(src, path.join(distViewer, name), { recursive: true });
  }
}

const useOxipng = hasOxipng();
const stats = [];
// Stage all characters registered in `assets/characters/registry.json` (plus legacy root fallback if present)
const regSrc = path.join(ASSETS_SRC, "characters", "registry.json");
if (fs.existsSync(regSrc)) {
  const distChars = path.join(distAssets, "characters");
  fs.mkdirSync(distChars, { recursive: true });
  fs.copyFileSync(regSrc, path.join(distChars, "registry.json"));
  const reg = JSON.parse(fs.readFileSync(regSrc, "utf-8"));
  for (const entry of reg.characters || []) {
    if (!entry || !entry.id) continue;
    const isRoot = entry.manifest === "manifest.json" || entry.assetsBase === "./";
    const charSrc = isRoot ? ASSETS_SRC : path.join(ASSETS_SRC, "characters", entry.id);
    const charDst = isRoot ? distAssets : path.join(distChars, entry.id);
    if (fs.existsSync(path.join(charSrc, "manifest.json"))) {
      stats.push(stageCharacterDir(charSrc, charDst, "manifest.json", useOxipng));
    }
  }
} else if (fs.existsSync(path.join(ASSETS_SRC, "manifest.json"))) {
  stats.push(stageCharacterDir(ASSETS_SRC, distAssets, "manifest.json", useOxipng));
}

const sfxSrc = path.join(ASSETS_SRC, "sfx");
if (fs.existsSync(sfxSrc) && fs.statSync(sfxSrc).isDirectory()) {
  fs.cpSync(sfxSrc, path.join(DIST, "assets", "sfx"), { recursive: true });
}

fs.writeFileSync(
  path.join(DIST, "index.html"),
  '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
    '<meta http-equiv="refresh" content="0;url=./viewer/index.html">' +
    "</head><body></body></html>\n",
  "utf-8"
);

for (const st of stats) {
  const fullMb = ((st.fullPixels * 4) / (1024 * 1024)).toFixed(1);
  const cropMb = ((st.croppedPixels * 4) / (1024 * 1024)).toFixed(1);
  const pct = st.fullPixels > 0 ? (100 * (1 - st.croppedPixels / st.fullPixels)).toFixed(1) : "0.0";
  const oxiTag = useOxipng ? " [oxipng]" : "";
  console.log(
    `[stage] ${st.name}: ${st.copiedLayers} tight-cropped layer PNGs${oxiTag} ` +
      `(GPU RGBA: ${fullMb} MB -> ${cropMb} MB, -${pct}%; PNGs: ${(st.fullBytes / 1048576).toFixed(2)} MB -> ${(st.croppedBytes / 1048576).toFixed(2)} MB)`
  );
}
