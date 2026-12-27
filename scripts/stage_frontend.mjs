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

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const DIST = path.join(ROOT, "dist");
const CACHE_DIR = path.join(ROOT, ".cache", "staged_webp");
const VIEWER_SRC = path.join(ROOT, "viewer");
const ASSETS_SRC = path.join(ROOT, "assets");
const WEBP_CACHE_VERSION = "webp-lossless-q100-m6-v2";
const INTERNAL_RESIZE_SCALE = 0.75;
const DANGLING_RESIZE_SCALE = 0.5;

// Single-codebase edition selector:
//   - "full" (default): includes opt-in 2.5D Destruction Mode (modules + internal/guard layers)
//   - "lite": strips Destruction Mode modules, UI flag, internal anatomy, and guard pose assets
function resolveEdition() {
  const args = process.argv.slice(2);
  let raw = (process.env.AGY_EDITION || "full").trim().toLowerCase();
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (a === "--lite" || a === "--no-destruction" || a === "--companion-only") {
      raw = "lite";
    } else if (a === "--full") {
      raw = "full";
    } else if (a.startsWith("--edition=")) {
      raw = a.slice("--edition=".length).trim();
    } else if (a === "--edition" && args[i + 1]) {
      raw = args[++i].trim().toLowerCase();
    }
  }
  return raw === "lite" || raw === "companion" || raw === "standard" ? "lite" : "full";
}

const EDITION = resolveEdition();
const INCLUDE_DESTRUCTION = EDITION !== "lite";
const LITE_EXCLUDED_VIEWER_FILES = new Set([
  "destruction.js",
  "destruction-tools.js",
  "destruction-status.js",
  "destruction-physics.js",
]);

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

function resizeRgbaBilinear(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8Array(dw * dh * 4);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let dy = 0; dy < dh; dy++) {
    const sy = Math.max(0, Math.min(sh - 1, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = sy - y0;
    const wy0 = 1 - wy;
    for (let dx = 0; dx < dw; dx++) {
      const sx = Math.max(0, Math.min(sw - 1, (dx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sx - x0;
      const wx0 = 1 - wx;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const dst = (dy * dw + dx) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * wx0 + src[i10 + c] * wx;
        const bot = src[i01 + c] * wx0 + src[i11 + c] * wx;
        out[dst + c] = Math.round(top * wy0 + bot * wy);
      }
    }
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

function detectPythonWebp() {
  if (process.env.AGY_STAGE_PNG_ONLY === "1") return null;
  for (const py of ["python", "python3"]) {
    try {
      const res = spawnSync(
        py,
        ["-X", "utf8", "-c", "from PIL import Image, features; assert features.check('webp')"],
        { stdio: "ignore" }
      );
      if (res.status === 0) return py;
    } catch (_) {}
  }
  return null;
}

const PY_WEBP_WORKER = `
import concurrent.futures, json, os, shutil, sys
from PIL import Image

jobs = json.load(sys.stdin)

def process_one(job):
    src = job["srcPath"]
    dst = job["dstWebpPath"]
    cache_webp = job["cacheWebp"]
    cache_meta = job["cacheMeta"]
    exp_w = int(job["canvasW"])
    exp_h = int(job["canvasH"])
    pad = int(job["pad"])
    exact = bool(job["exact"])
    fixed_crop = job.get("fixedCrop")
    def_bbox = job.get("defBbox")
    resize_scale = float(job.get("resizeScale") or 1.0)

    with Image.open(src) as im:
        rgba = im.convert("RGBA")
        w, h = rgba.size
        crop_rect = None
        if w == exp_w and h == exp_h:
            if fixed_crop and len(fixed_crop) == 4:
                crop_rect = [int(v) for v in fixed_crop]
            else:
                alpha_bb = rgba.getchannel("A").getbbox()
                if alpha_bb is not None:
                    min_x, min_y, max_x_ex, max_y_ex = alpha_bb
                    max_x = max_x_ex - 1
                    max_y = max_y_ex - 1
                    if def_bbox and len(def_bbox) == 4:
                        min_x = min(min_x, int(def_bbox[0]))
                        min_y = min(min_y, int(def_bbox[1]))
                        max_x = max(max_x, int(def_bbox[2]))
                        max_y = max(max_y, int(def_bbox[3]))
                    rx0 = max(0, min_x - pad)
                    ry0 = max(0, min_y - pad)
                    rx1 = min(w, max_x + 1 + pad)
                    ry1 = min(h, max_y + 1 + pad)
                    crop_rect = [rx0, ry0, max(1, rx1 - rx0), max(1, ry1 - ry0)]
        if crop_rect is not None:
            rx0, ry0, rw, rh = crop_rect
            out_im = rgba.crop((rx0, ry0, rx0 + rw, ry0 + rh))
        else:
            out_im = rgba

        if 0.1 < resize_scale < 0.999:
            tw = max(1, round(out_im.width * resize_scale))
            th = max(1, round(out_im.height * resize_scale))
            out_im = out_im.resize((tw, th), Image.Resampling.LANCZOS)

        out_w, out_h = out_im.size
        os.makedirs(os.path.dirname(cache_webp), exist_ok=True)
        tmp_webp = cache_webp + f".{os.getpid()}.tmp"
        out_im.save(tmp_webp, format="WEBP", lossless=True, quality=100, method=6, exact=exact)
        os.replace(tmp_webp, cache_webp)
        webp_bytes = os.path.getsize(cache_webp)
        meta = {
            "cropRect": crop_rect,
            "origW": w,
            "origH": h,
            "outW": out_w,
            "outH": out_h,
            "webpBytes": webp_bytes,
        }
        tmp_meta = cache_meta + f".{os.getpid()}.tmp"
        with open(tmp_meta, "w", encoding="utf-8") as mf:
            json.dump(meta, mf)
        os.replace(tmp_meta, cache_meta)
        shutil.copyfile(cache_webp, dst)
        return {"idx": job["idx"], **meta}

max_workers = max(1, min(os.cpu_count() or 4, len(jobs)))
results = []
with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
    for r in pool.map(process_one, jobs):
        results.append(r)

json.dump(results, sys.stdout)
`;

function computeWebpCacheKey(srcBuf, def, pad, exact, fixedCrop, resizeScale = 1.0) {
  const h = crypto.createHash("sha256");
  h.update(WEBP_CACHE_VERSION);
  h.update("|");
  h.update(String(pad));
  h.update("|");
  h.update(exact ? "1" : "0");
  h.update("|");
  h.update(String(resizeScale));
  h.update("|");
  h.update(JSON.stringify(fixedCrop || def?.bbox || null));
  h.update("|");
  h.update(srcBuf);
  return h.digest("hex");
}

function shouldKeepExactTransparentRgb(def) {
  const id = def?.id || "";
  // Preserve deliberate 3px white-on-white edge-bleed on Quasar head_base / jaw_lower
  return id === "head_base" || id === "jaw_lower";
}

function stageCharacterDir(srcDir, dstDir, manifestRel = "manifest.json", useOxipng = false, pythonWebpBin = null) {
  const manifestPath = path.join(srcDir, manifestRel);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  const layersSrc = path.join(srcDir, "layers");
  const layersDst = path.join(dstDir, "layers");
  fs.mkdirSync(layersDst, { recursive: true });

  const layerDefById = new Map();
  const stageTargets = [];
  const seenFiles = new Set();

  if (!INCLUDE_DESTRUCTION) {
    // Strip Destruction Mode assets & metadata from staged Lite manifest (canonical source untouched)
    if (manifest.rigConfig && typeof manifest.rigConfig === "object") {
      delete manifest.rigConfig.destruction;
    }
    for (const layer of manifest.layers || []) {
      delete layer.internalFile;
      delete layer.poses;
      delete layer.breachCutout;
    }
  }

  for (const layer of manifest.layers || []) {
    if (!layer.file) continue;
    layerDefById.set(layer.id, layer);
    const name = path.basename(layer.file);
    const key = name.toLowerCase();
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      stageTargets.push({ name, def: layer, poseSpec: null, isVariant: false, isInternal: false, isPose: false });
    }
    for (const poseSpec of Object.values(layer.poses || {})) {
      if (!poseSpec?.file) continue;
      const pName = path.basename(poseSpec.file);
      const pKey = pName.toLowerCase();
      if (!seenFiles.has(pKey)) {
        seenFiles.add(pKey);
        stageTargets.push({ name: pName, def: layer, poseSpec, isVariant: false, isInternal: false, isPose: true });
      }
    }
  }
  for (const layer of manifest.layers || []) {
    if (layer.internalFile) {
      const name = path.basename(layer.internalFile);
      const key = name.toLowerCase();
      if (!seenFiles.has(key)) {
        seenFiles.add(key);
        stageTargets.push({ name, def: layer, poseSpec: null, isVariant: true, isInternal: true, isPose: false });
      }
    }
    for (const poseSpec of Object.values(layer.poses || {})) {
      if (!poseSpec?.internalFile) continue;
      const piName = path.basename(poseSpec.internalFile);
      const piKey = piName.toLowerCase();
      if (!seenFiles.has(piKey)) {
        seenFiles.add(piKey);
        stageTargets.push({ name: piName, def: layer, poseSpec, isVariant: true, isInternal: true, isPose: true });
      }
    }
  }
  for (const spec of Object.values(manifest.variants || {})) {
    for (const [layerId, relFile] of Object.entries(spec?.layers || {})) {
      if (typeof relFile !== "string" || !relFile.toLowerCase().endsWith(".png")) continue;
      const name = path.basename(relFile);
      const key = name.toLowerCase();
      if (!seenFiles.has(key)) {
        seenFiles.add(key);
        stageTargets.push({ name, def: layerDefById.get(layerId) || null, poseSpec: null, isVariant: true, isInternal: false, isPose: false });
      }
    }
  }
  const danglingAssets = manifest.rigConfig?.destruction?.danglingAssets || {};
  for (const dSpec of Object.values(danglingAssets)) {
    if (!dSpec || typeof dSpec.file !== "string") continue;
    const name = path.basename(dSpec.file);
    const key = name.toLowerCase();
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      stageTargets.push({ name, def: null, poseSpec: null, isVariant: true, isInternal: true, isPose: false, isDangling: true });
    }
  }

  let copiedLayers = 0;
  let fullPixels = 0;
  let croppedPixels = 0;
  let fullBytes = 0;
  let croppedBytes = 0;
  let cacheHits = 0;
  let encodedWebp = 0;
  const stagedExtByName = new Map();

  if (pythonWebpBin) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    // Process base layers first so any variant layers inherit base `def.cropRect`
    const orderedTargets = [
      ...stageTargets.filter((t) => !t.isVariant),
      ...stageTargets.filter((t) => t.isVariant),
    ];

    const runPhase = (targets) => {
      const pendingJobs = [];
      for (const target of targets) {
        const { name, def, poseSpec, isVariant, isInternal, isPose, isDangling } = target;
        const srcPath = path.join(layersSrc, name);
        if (!fs.existsSync(srcPath)) {
          if (!isVariant || isInternal) throw new Error(`Missing manifest layer PNG: ${srcPath}`);
          continue;
        }
        const srcBuf = fs.readFileSync(srcPath);
        fullBytes += srcBuf.length;

        const webpName = name.replace(/\.png$/i, ".webp");
        const dstWebpPath = path.join(layersDst, webpName);
        const pad = computeLayerCropPad(def);
        const exact = isInternal || isPose ? false : shouldKeepExactTransparentRgb(def);
        const fixedCrop = isVariant
          ? (isPose
              ? (Array.isArray(poseSpec?.cropRect) && poseSpec.cropRect.length === 4 ? poseSpec.cropRect : null)
              : (Array.isArray(def?.cropRect) && def.cropRect.length === 4 ? def.cropRect : null))
          : null;
        const resizeScale = isDangling
          ? DANGLING_RESIZE_SCALE
          : isInternal && def
          ? INTERNAL_RESIZE_SCALE
          : 1.0;
        const targetBbox = isPose ? (poseSpec?.bbox || null) : (def?.bbox || null);
        const cacheKey = computeWebpCacheKey(srcBuf, { bbox: targetBbox }, pad, exact, fixedCrop, resizeScale);
        const cacheWebp = path.join(CACHE_DIR, `${cacheKey}.webp`);
        const cacheMeta = path.join(CACHE_DIR, `${cacheKey}.json`);

        if (fs.existsSync(cacheWebp) && fs.existsSync(cacheMeta)) {
          try {
            const meta = JSON.parse(fs.readFileSync(cacheMeta, "utf-8"));
            fs.copyFileSync(cacheWebp, dstWebpPath);
            if (isPose && !isVariant && Array.isArray(meta.cropRect) && meta.cropRect.length === 4) {
              poseSpec.cropRect = meta.cropRect;
            } else if (!isVariant && Array.isArray(meta.cropRect) && meta.cropRect.length === 4) {
              def.cropRect = meta.cropRect;
            }
            if (meta.origW === manifest.canvas.width && meta.origH === manifest.canvas.height) {
              fullPixels += meta.origW * meta.origH;
              const stagedPx =
                meta.outW && meta.outH
                  ? meta.outW * meta.outH
                  : meta.cropRect
                  ? meta.cropRect[2] * meta.cropRect[3]
                  : meta.origW * meta.origH;
              croppedPixels += stagedPx;
            }
            croppedBytes += fs.statSync(dstWebpPath).size;
            stagedExtByName.set(name.toLowerCase(), webpName);
            copiedLayers++;
            cacheHits++;
            continue;
          } catch (_) {}
        }

        pendingJobs.push({
          idx: pendingJobs.length,
          target,
          webpName,
          srcPath,
          dstWebpPath,
          cacheWebp,
          cacheMeta,
          canvasW: manifest.canvas.width,
          canvasH: manifest.canvas.height,
          pad,
          exact,
          fixedCrop,
          resizeScale,
          defBbox: targetBbox,
        });
      }

      if (pendingJobs.length > 0) {
        const pyPayload = pendingJobs.map((j) => ({
          idx: j.idx,
          srcPath: j.srcPath,
          dstWebpPath: j.dstWebpPath,
          cacheWebp: j.cacheWebp,
          cacheMeta: j.cacheMeta,
          canvasW: j.canvasW,
          canvasH: j.canvasH,
          pad: j.pad,
          exact: j.exact,
          fixedCrop: j.fixedCrop,
          resizeScale: j.resizeScale,
          defBbox: j.defBbox,
        }));
        const res = spawnSync(pythonWebpBin, ["-X", "utf8", "-c", PY_WEBP_WORKER], {
          input: JSON.stringify(pyPayload),
          encoding: "utf-8",
          maxBuffer: 16 * 1024 * 1024,
        });
        if (res.status !== 0) {
          throw new Error(`Python lossless WebP staging failed: ${res.stderr || res.stdout}`);
        }
        const results = JSON.parse(res.stdout);
        for (const r of results) {
          const job = pendingJobs[r.idx];
          const { name, def, poseSpec, isVariant, isPose } = job.target;
          if (isPose && !isVariant && Array.isArray(r.cropRect) && r.cropRect.length === 4) {
            poseSpec.cropRect = r.cropRect;
          } else if (!isVariant && Array.isArray(r.cropRect) && r.cropRect.length === 4) {
            def.cropRect = r.cropRect;
          }
          if (r.origW === manifest.canvas.width && r.origH === manifest.canvas.height) {
            fullPixels += r.origW * r.origH;
            const stagedPx =
              r.outW && r.outH
                ? r.outW * r.outH
                : r.cropRect
                ? r.cropRect[2] * r.cropRect[3]
                : r.origW * r.origH;
            croppedPixels += stagedPx;
          }
          croppedBytes += r.webpBytes;
          stagedExtByName.set(name.toLowerCase(), job.webpName);
          copiedLayers++;
          encodedWebp++;
        }
      }
    };

    runPhase(orderedTargets.filter((t) => !t.isVariant));
    runPhase(orderedTargets.filter((t) => t.isVariant));

    // Point staged dist/ manifest entries to their lossless .webp filenames
    for (const layer of manifest.layers || []) {
      if (layer.file) {
        const base = path.basename(layer.file).toLowerCase();
        const mapped = stagedExtByName.get(base);
        if (mapped) {
          const dir = path.posix.dirname(layer.file.replace(/\\/g, "/"));
          layer.file = dir === "." ? mapped : `${dir}/${mapped}`;
        }
      }
      if (layer.internalFile) {
        const base = path.basename(layer.internalFile).toLowerCase();
        const mapped = stagedExtByName.get(base);
        if (mapped) {
          const dir = path.posix.dirname(layer.internalFile.replace(/\\/g, "/"));
          layer.internalFile = dir === "." ? mapped : `${dir}/${mapped}`;
        }
      }
      for (const poseSpec of Object.values(layer.poses || {})) {
        if (poseSpec?.file) {
          const base = path.basename(poseSpec.file).toLowerCase();
          const mapped = stagedExtByName.get(base);
          if (mapped) {
            const dir = path.posix.dirname(poseSpec.file.replace(/\\/g, "/"));
            poseSpec.file = dir === "." ? mapped : `${dir}/${mapped}`;
          }
        }
        if (poseSpec?.internalFile) {
          const base = path.basename(poseSpec.internalFile).toLowerCase();
          const mapped = stagedExtByName.get(base);
          if (mapped) {
            const dir = path.posix.dirname(poseSpec.internalFile.replace(/\\/g, "/"));
            poseSpec.internalFile = dir === "." ? mapped : `${dir}/${mapped}`;
          }
        }
      }
    }
    for (const spec of Object.values(manifest.variants || {})) {
      if (!spec?.layers) continue;
      for (const [layerId, relFile] of Object.entries(spec.layers)) {
        if (typeof relFile !== "string") continue;
        const base = path.basename(relFile).toLowerCase();
        const mapped = stagedExtByName.get(base);
        if (mapped) {
          const dir = path.posix.dirname(relFile.replace(/\\/g, "/"));
          spec.layers[layerId] = dir === "." ? mapped : `${dir}/${mapped}`;
        }
      }
    }
    for (const dSpec of Object.values(manifest.rigConfig?.destruction?.danglingAssets || {})) {
      if (!dSpec || typeof dSpec.file !== "string") continue;
      const base = path.basename(dSpec.file).toLowerCase();
      const mapped = stagedExtByName.get(base);
      if (mapped) {
        const dir = path.posix.dirname(dSpec.file.replace(/\\/g, "/"));
        dSpec.file = dir === "." ? mapped : `${dir}/${mapped}`;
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
      croppedBytes,
      format: "WebP",
      cacheHits,
      encodedWebp,
    };
  }

  for (const { name, def, poseSpec, isVariant, isInternal, isPose, isDangling } of stageTargets) {
    const srcPath = path.join(layersSrc, name);
    if (!fs.existsSync(srcPath)) {
      if (!isVariant || isInternal) {
        throw new Error(`Missing manifest layer PNG: ${srcPath}`);
      }
      continue;
    }
    const dstPath = path.join(layersDst, name);
    const srcBuf = fs.readFileSync(srcPath);
    fullBytes += srcBuf.length;

    const decoded = def || isDangling ? decodeRgbaPng(srcBuf) : null;

    if (decoded && decoded.width === manifest.canvas.width && decoded.height === manifest.canvas.height) {
      const { width, height, rgba } = decoded;
      fullPixels += width * height;

      let cropBox = null;
      if (isVariant && isPose && Array.isArray(poseSpec?.cropRect) && poseSpec.cropRect.length === 4) {
        cropBox = poseSpec.cropRect;
      } else if (isVariant && !isPose && Array.isArray(def.cropRect) && def.cropRect.length === 4) {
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
          const refBbox = isPose ? poseSpec?.bbox : def.bbox;
          if (Array.isArray(refBbox) && refBbox.length === 4) {
            minX = Math.min(minX, Math.floor(refBbox[0]));
            minY = Math.min(minY, Math.floor(refBbox[1]));
            maxX = Math.max(maxX, Math.ceil(refBbox[2]));
            maxY = Math.max(maxY, Math.ceil(refBbox[3]));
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
        let outRgba = cropRgba(rgba, width, rx0, ry0, rw, rh);
        let outW = rw;
        let outH = rh;
        if (isInternal && def) {
          outW = Math.max(1, Math.round(rw * INTERNAL_RESIZE_SCALE));
          outH = Math.max(1, Math.round(rh * INTERNAL_RESIZE_SCALE));
          outRgba = resizeRgbaBilinear(outRgba, rw, rh, outW, outH);
        }
        const outPng = encodeRgbaPng(outRgba, outW, outH, useOxipng);
        fs.writeFileSync(dstPath, outPng);
        if (isPose && !isVariant && poseSpec) {
          poseSpec.cropRect = [rx0, ry0, rw, rh];
        } else if (!isVariant) {
          def.cropRect = [rx0, ry0, rw, rh];
        }
        croppedPixels += outW * outH;
        croppedBytes += outPng.length;
      } else {
        fs.writeFileSync(dstPath, srcBuf);
        croppedPixels += width * height;
        croppedBytes += srcBuf.length;
      }
    } else if (isDangling && decoded) {
      const outW = Math.max(1, Math.round(decoded.width * DANGLING_RESIZE_SCALE));
      const outH = Math.max(1, Math.round(decoded.height * DANGLING_RESIZE_SCALE));
      const outRgba = resizeRgbaBilinear(decoded.rgba, decoded.width, decoded.height, outW, outH);
      const outPng = encodeRgbaPng(outRgba, outW, outH, useOxipng);
      fs.writeFileSync(dstPath, outPng);
      croppedBytes += outPng.length;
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
    format: "PNG",
    cacheHits: 0,
    encodedWebp: 0,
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
    if (!INCLUDE_DESTRUCTION && LITE_EXCLUDED_VIEWER_FILES.has(name.toLowerCase())) {
      continue;
    }
    if (!INCLUDE_DESTRUCTION && name === "index.html") {
      let html = fs.readFileSync(src, "utf-8");
      const marker = "<script>";
      const idx = html.indexOf(marker);
      if (idx === -1) {
        throw new Error("Could not find head <script> tag in viewer/index.html for Lite feature flag injection");
      }
      html =
        html.slice(0, idx + marker.length) +
        "\n    window.__AGY_ENABLE_DESTRUCTION__ = false;" +
        html.slice(idx + marker.length);
      fs.writeFileSync(path.join(distViewer, name), html, "utf-8");
    } else {
      fs.copyFileSync(src, path.join(distViewer, name));
    }
  } else if (st.isDirectory() && name === "fonts") {
    fs.cpSync(src, path.join(distViewer, name), { recursive: true });
  }
}

const pythonWebpBin = detectPythonWebp();
const useOxipng = pythonWebpBin ? false : hasOxipng();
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
      stats.push(stageCharacterDir(charSrc, charDst, "manifest.json", useOxipng, pythonWebpBin));
    }
  }
} else if (fs.existsSync(path.join(ASSETS_SRC, "manifest.json"))) {
  stats.push(stageCharacterDir(ASSETS_SRC, distAssets, "manifest.json", useOxipng, pythonWebpBin));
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

console.log(
  `[stage] Edition: ${EDITION} (${INCLUDE_DESTRUCTION ? "Destruction Mode enabled" : "Companion-only, Destruction Mode stripped"})`
);
for (const st of stats) {
  const fullMb = ((st.fullPixels * 4) / (1024 * 1024)).toFixed(1);
  const cropMb = ((st.croppedPixels * 4) / (1024 * 1024)).toFixed(1);
  const pct = st.fullPixels > 0 ? (100 * (1 - st.croppedPixels / st.fullPixels)).toFixed(1) : "0.0";
  const tag =
    st.format === "WebP"
      ? ` [lossless WebP m6: ${st.cacheHits} cached, ${st.encodedWebp} encoded]`
      : useOxipng
      ? " [oxipng]"
      : "";
  console.log(
    `[stage] ${st.name}: ${st.copiedLayers} tight-cropped layers${tag} ` +
      `(GPU RGBA: ${fullMb} MB -> ${cropMb} MB, -${pct}%; Disk: ${(st.fullBytes / 1048576).toFixed(2)} MB -> ${(st.croppedBytes / 1048576).toFixed(2)} MB)`
  );
}
