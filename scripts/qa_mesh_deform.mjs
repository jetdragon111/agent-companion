#!/usr/bin/env node
/**
 * qa_mesh_deform.mjs - Zero-dependency CPU QA suite for WebGL2 rigging safety & Phase A checks.
 *
 * Verifies:
 *   1. Triangle signed-area inversion & collapse sweep (area > 0, area / area0 >= 0.15)
 *      1A: Live MechaSharkRig simulation across all 9 states x physicsStrength x gaze + pokes
 *      1B: Analytical extremes across all 7 active deform modes (real baked aSoftWeight)
 *   2. Socket-seam weld accuracy (<= 0.01 px) for shoulders, neck, and upper pelvis
 *   3. 120Hz fixed-timestep determinism & FPS-invariance (60 fps vs 30 fps)
 *   4. Staggered facial reaction timing (gaze -> brow/lid -> jaw) & continuous pet elapsed preservation
 *   5. Yaw-coupled foreshortening & head_base eye-socket cutout bleed coverage
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeRgbaPng as decodeRgbaPngShared } from "./lib/png_rgba.mjs";
import { MechaSharkRig, evalTorsoDeform } from "../viewer/rig.js";
import { WebGL2RigEngine } from "../viewer/engine.js";
import { WebGL2ParticleVFX } from "../viewer/vfx.js";
import { DestructionController, registerDestructionTool, projectPointToArmSleeve, unprojectArmSleeveToPoint } from "../viewer/destruction.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const ASSETS_DIR = path.join(ROOT, "assets");
const SHARK_CHAR_DIR = path.join(ASSETS_DIR, "characters", "mecha_shark");
const MANIFEST_PATH = fs.existsSync(path.join(SHARK_CHAR_DIR, "manifest.json"))
  ? path.join(SHARK_CHAR_DIR, "manifest.json")
  : path.join(ASSETS_DIR, "manifest.json");
const SHARK_ASSETS_DIR = path.dirname(MANIFEST_PATH);

const MIN_AREA_RATIO = 0.15;
const MAX_SEAM_ERROR_PX = 0.01;
const MESH_PAD = 16;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function decodeRgbaPng(buf) {
  const res = decodeRgbaPngShared(buf);
  if (!res) throw new Error("Failed to decode RGBA PNG");
  return res;
}

function loadLayerPng(manifest, layerId, baseDir = SHARK_ASSETS_DIR) {
  const def = manifest.layers.find((l) => l.id === layerId);
  if (!def) throw new Error(`Layer not found in manifest: ${layerId}`);
  const fullPath = path.join(baseDir, def.file);
  return decodeRgbaPng(fs.readFileSync(fullPath));
}

function buildSampleMap(img, def) {
  const scale = 4;
  const bb = def.bbox;
  const pad = def.mesh?.softMuscle ? 28 : 20;
  const rx0 = Math.max(0, Math.floor(bb[0]) - pad);
  const ry0 = Math.max(0, Math.floor(bb[1]) - pad);
  const rx1 = Math.min(img.width, Math.ceil(bb[2]) + 1 + pad);
  const ry1 = Math.min(img.height, Math.ceil(bb[3]) + 1 + pad);
  const rw = Math.max(1, rx1 - rx0);
  const rh = Math.max(1, ry1 - ry0);
  const sw = Math.max(1, Math.round(rw / scale));
  const sh = Math.max(1, Math.round(rh / scale));
  const data = new Uint8Array(sw * sh * 4);

  // Box-average 4x4 downsampling matching canvas drawImage closely
  for (let sy = 0; sy < sh; sy++) {
    const py0 = ry0 + Math.floor((sy * rh) / sh);
    const py1 = Math.max(py0 + 1, ry0 + Math.floor(((sy + 1) * rh) / sh));
    for (let sx = 0; sx < sw; sx++) {
      const px0 = rx0 + Math.floor((sx * rw) / sw);
      const px1 = Math.max(px0 + 1, rx0 + Math.floor(((sx + 1) * rw) / sw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let y = py0; y < py1 && y < img.height; y++) {
        const row = y * img.width * 4;
        for (let x = px0; x < px1 && x < img.width; x++) {
          const i = row + x * 4;
          const av = img.rgba[i + 3];
          r += img.rgba[i] * av;
          g += img.rgba[i + 1] * av;
          b += img.rgba[i + 2] * av;
          a += av;
          count++;
        }
      }
      const out = (sy * sw + sx) * 4;
      if (a > 0) {
        data[out] = Math.round(r / a);
        data[out + 1] = Math.round(g / a);
        data[out + 2] = Math.round(b / a);
      }
      data[out + 3] = Math.round(a / Math.max(1, count));
    }
  }
  return { offsetX: rx0, offsetY: ry0, width: sw, height: sh, scale, channels: 4, data };
}

function sampleMuscleSoftness(manifest, sampleMap, px, py, layerId) {
  if (!sampleMap) return 0.0;
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;
  const smCfg = manifest.rigConfig?.softMuscle || {};
  const bounds = smCfg.bounds?.[layerId];
  const nx = px / cw;
  const ny = py / ch;
  if (bounds) {
    if (typeof bounds.minNormY === "number" && ny <= bounds.minNormY) return 0.0;
    if (typeof bounds.maxNormY === "number" && ny >= bounds.maxNormY) return 0.0;
    if (typeof bounds.minNormX === "number" && nx < bounds.minNormX) return 0.0;
    if (typeof bounds.maxNormX === "number" && nx > bounds.maxNormX) return 0.0;
    if (typeof bounds.minPxX === "number" && px < bounds.minPxX) return 0.0;
    if (typeof bounds.maxPxX === "number" && px > bounds.maxPxX) return 0.0;
  }
  const uniformMode = smCfg.mode === "uniform";
  const [lumLo, lumHi] = smCfg.lumRange || [78, 108];
  const [steelLo, steelHi] = smCfg.coolSteelRange || [8, 14];
  const [inkLo, inkHi] = smCfg.pureInkRange || [14, 26];

  const { offsetX, offsetY, width, height, scale, data } = sampleMap;
  const cx = Math.round((px - offsetX) / scale);
  const cy = Math.round((py - offsetY) / scale);
  const radius = 4;
  let sumW = 0;
  let sumSoft = 0;

  for (let dy = -radius; dy <= radius; dy++) {
    const sy = cy + dy;
    if (sy < 0 || sy >= height) continue;
    for (let dx = -radius; dx <= radius; dx++) {
      const sx = cx + dx;
      if (sx < 0 || sx >= width) continue;
      const idx = (sy * width + sx) * 4;
      const a = data[idx + 3];
      if (a < 36) continue;
      let soft = 1.0;
      if (!uniformMode) {
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const coolSteel = b - r;
        const darkScore = 1.0 - smoothstep(lumLo, lumHi, lum);
        const notSteelTint = 1.0 - smoothstep(steelLo, steelHi, coolSteel);
        const notPureInk = smoothstep(inkLo, inkHi, lum);
        soft = darkScore * notSteelTint * (0.20 + 0.80 * notPureInk);
      }
      const w = a / 255.0;
      sumSoft += soft * w;
      sumW += w;
    }
  }
  return sumW > 0.001 ? sumSoft / sumW : 0.0;
}

const DEFORM_MODE_MAP = {
  rigid: 0,
  torso_breath: 1,
  tail_bend: 2,
  arm_pendulum: 3,
  legs_anchor: 4,
  jaw_open: 5,
  neck_soft: 6,
  eyelid_curve: 7,
  wing_flap: 8,
  brow_ridge: 9,
};

function computeLocalizedPoke(fx, fy, softImpulse) {
  const dx = fx - softImpulse[2];
  const dy = fy - softImpulse[3];
  const dist2 = dx * dx + dy * dy;
  const falloff = Math.exp(-dist2 * 16.0);
  return [softImpulse[0] * falloff, softImpulse[1] * falloff];
}

/**
 * Exact CPU mirror of VERT_SRC applyLocalDeform in viewer/engine.js.
 */
function applyLocalDeform(
  mode,
  px,
  py,
  fx,
  fy,
  softW,
  pivotPx,
  canvasSize,
  deformParams,
  softJiggle,
  softJiggleAux,
  pelvisSoft,
  softImpulse,
  tailCfg = null,
  torsoZones = null
) {
  const rawPoke = computeLocalizedPoke(fx, fy, softImpulse);
  const pokeX = rawPoke[0] * softW;
  const pokeY = rawPoke[1] * softW;
  const aux = softJiggleAux || [0, 0, 0, 0];
  const tz = Array.isArray(torsoZones) && torsoZones.length === 4 ? torsoZones : [0.18, 0.30, 0.62, 0.38];

  if (mode === 1) {
    // torso_breath
    const breath = deformParams[0];
    const lean = deformParams[1];
    const chestPuff = deformParams[2];
    const upperW = smoothstep(0.84, 0.14, fy);
    const midChest = Math.sin(clamp((0.84 - fy) / 0.84, 0.0, 1.0) * 3.14159);
    const dx =
      (px - pivotPx[0]) * ((breath * 0.011 + chestPuff * 0.014) * midChest) +
      Math.sin(lean) * (pivotPx[1] - py) * upperW;
    const dy =
      -(breath * 9.0 + chestPuff * 10.0) * upperW +
      (1.0 - Math.cos(lean)) * (pivotPx[1] - py) * 0.35 * upperW;

    const edgeSafeX = smoothstep(0.06, 0.18, fx) * smoothstep(0.94, 0.82, fx);
    const edgeSafeTop = smoothstep(tz[0], tz[1], fy);
    const chestZone = smoothstep(tz[2], tz[1], fy) * edgeSafeTop * edgeSafeX;
    const absZone = smoothstep(tz[3], tz[3] + 0.18, fy) * smoothstep(0.84, 0.66, fy) * edgeSafeX;
    const groinX = smoothstep(0.24, 0.38, fx) * smoothstep(0.76, 0.62, fx);
    const groinY = smoothstep(0.70, 0.83, fy) * smoothstep(1.0, 0.93, fy);
    const groinZone = groinX * groinY;

    const topDownGuard = smoothstep(tz[0] + 0.03, tz[1] + 0.05, fy);
    const rightSide = smoothstep(0.54, 0.46, fx);
    const rawChestX = mix(softJiggle[0], aux[0], rightSide);
    const rawChestY = mix(softJiggle[1], aux[1], rightSide);
    const chestDispX = rawChestX;
    const chestDispY = Math.min(rawChestY, 0.0) + Math.max(rawChestY, 0.0) * topDownGuard;
    const guardedPokeX = pokeX;
    const guardedPokeY =
      Math.min(pokeY, 0.0) +
      Math.max(pokeY, 0.0) * mix(topDownGuard, 1.0, smoothstep(tz[1] + 0.04, tz[1] + 0.14, fy));

    const mjX = (chestDispX * chestZone + softJiggle[2] * absZone + pelvisSoft[0] * groinZone) * softW;
    const mjY = (chestDispY * chestZone + softJiggle[3] * absZone + pelvisSoft[1] * groinZone) * softW;
    const pokeGate = Math.max(smoothstep(0.88, 0.72, fy) * edgeSafeX * edgeSafeTop, groinZone);
    return [px + dx + mjX + guardedPokeX * pokeGate, py + dy + mjY + guardedPokeY * pokeGate];
  }
  if (mode === 2) {
    // tail_bend: optional static belly rounding + arc-length-preserving 3-segment spine FK + smooth LBS
    let basePy = py;
    const tb = tailCfg?.bellyBulge;
    if (tb && tb[0] > 0.01) {
      const dxNorm = clamp((fx - tb[1]) / Math.max(0.05, tb[2]), -1.0, 1.0);
      const bxB = 0.5 + 0.5 * Math.cos(dxNorm * Math.PI);
      const byB = smoothstep(tb[3], 0.98, fy);
      basePy += tb[0] * bxB * byB;
    }
    const rawAx = tailCfg?.axis?.[0] ?? 0.921728;
    const rawAy = tailCfg?.axis?.[1] ?? 0.387837;
    const aLen = Math.hypot(rawAx, rawAy) || 1.0;
    const axisX = rawAx / aLen;
    const axisY = rawAy / aLen;
    const perpX = -axisY;
    const perpY = axisX;
    const segL = Math.max(80.0, tailCfg?.segLen ?? 280.0);

    const rx = px - pivotPx[0];
    const ry = basePy - pivotPx[1];
    const along = rx * axisX + ry * axisY;
    const across = rx * perpX + ry * perpY;

    const th0 = deformParams[0];
    const th1 = th0 + deformParams[1];
    const th2 = th1 + deformParams[2];

    const T0x = Math.cos(th0), T0y = Math.sin(th0);
    const N0x = -T0y, N0y = T0x;
    const T1x = Math.cos(th1), T1y = Math.sin(th1);
    const N1x = -T1y, N1y = T1x;
    const T2x = Math.cos(th2), T2y = Math.sin(th2);
    const N2x = -T2y, N2y = T2x;

    const P1x = T0x * segL, P1y = T0y * segL;
    const P2x = P1x + T1x * segL, P2y = P1y + T1y * segL;

    const qRx = along, qRy = across;
    const q0x = T0x * along + N0x * across;
    const q0y = T0y * along + N0y * across;
    const q1x = P1x + T1x * (along - segL) + N1x * across;
    const q1y = P1y + T1y * (along - segL) + N1y * across;
    const q2x = P2x + T2x * (along - 2.0 * segL) + N2x * across;
    const q2y = P2y + T2y * (along - 2.0 * segL) + N2y * across;

    const u = along / segL;
    const t0 = smoothstep(-0.15, 0.55, u);
    const t1 = smoothstep(0.55, 1.45, u);
    const t2 = smoothstep(1.55, 2.45, u);
    let bx = mix(qRx, q0x, t0);
    let by = mix(qRy, q0y, t0);
    bx = mix(bx, q1x, t1);
    by = mix(by, q1y, t1);
    bx = mix(bx, q2x, t2);
    by = mix(by, q2y, t2);
    return [pivotPx[0] + axisX * bx + perpX * by, pivotPx[1] + axisY * bx + perpY * by];
  }
  if (mode === 3) {
    // arm_pendulum
    const lag = deformParams[0];
    const w = smoothstep(0.28, 1.0, fy);
    const w2 = w * w;
    const rx = px - pivotPx[0];
    const ry = py - pivotPx[1];
    const a = lag * w2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const baseX = pivotPx[0] + (rx * c - ry * s);
    const baseY = pivotPx[1] + (rx * s + ry * c);
    const muscleZone = smoothstep(0.05, 0.14, fy) * smoothstep(0.76, 0.64, fy);
    return [
      baseX + (softJiggle[0] * softW + pokeX) * muscleZone,
      baseY + (softJiggle[1] * softW + pokeY) * muscleZone,
    ];
  }
  if (mode === 4) {
    // legs_anchor (matches VERT_SRC: w>=1.5 pelvis_base, 0.5<=w<1.5 single leg, w<0.5 unified legs_base)
    const swayX = deformParams[0];
    const crouchY = deformParams[1];
    const legExtendPx = deformParams[2] || 0;
    const legMode = deformParams[3] || 0;
    if (legMode >= 1.5) {
      const pelvisZone =
        smoothstep(0.22, 0.44, fy) *
        smoothstep(0.98, 0.78, fy) *
        smoothstep(0.24, 0.38, fx) *
        smoothstep(0.76, 0.62, fx);
      const backX = softJiggle[0] * 0.80;
      const backY = Math.min(softJiggle[1], 0.0) * 0.92 + Math.max(softJiggle[1], 0.0) * 0.52;
      return [
        px + (backX * pelvisZone + pokeX * pelvisZone) * softW,
        py + (backY * pelvisZone + pokeY * pelvisZone) * softW,
      ];
    }
    const legStretchY =
      legExtendPx * (0.46 * smoothstep(0.32, 0.60, fy) + 0.54 * smoothstep(0.65, 0.86, fy));
    if (legMode >= 0.5) {
      const hipW = smoothstep(0.92, 0.24, fy);
      const legMuscleZone = smoothstep(0.05, 0.14, fy) * smoothstep(0.84, 0.72, fy);
      return [
        px + swayX * hipW + (softJiggle[2] * softW + pokeX) * legMuscleZone,
        py + crouchY * hipW + legStretchY + (softJiggle[3] * softW + pokeY) * legMuscleZone,
      ];
    }
    const hipW = smoothstep(0.92, 0.36, fy);
    const centerGroinCol =
      smoothstep(0.30, 0.41, fx) * smoothstep(0.70, 0.59, fx) * smoothstep(0.48, 0.36, fy);
    const notCenterGroin = 1.0 - centerGroinCol;
    const pelvisZone =
      smoothstep(0.46, 0.24, fy) *
      smoothstep(0.06, 0.20, fy) *
      smoothstep(0.24, 0.38, fx) *
      smoothstep(0.76, 0.62, fx);
    const thighZone =
      smoothstep(0.24, 0.38, fy) * smoothstep(0.62, 0.48, fy) * notCenterGroin;
    const backX = softJiggle[0] * 0.80;
    const backY = Math.min(softJiggle[1], 0.0) * 0.92 + Math.max(softJiggle[1], 0.0) * 0.52;
    const rightSide = smoothstep(0.54, 0.46, fx);
    const rawThighX = mix(softJiggle[2], aux[0], rightSide);
    const rawThighY = mix(softJiggle[3], aux[1], rightSide);
    const legSoftX = (backX * pelvisZone + rawThighX * thighZone) * softW;
    const legSoftY = (backY * pelvisZone + rawThighY * thighZone) * softW;
    const pokeGate = smoothstep(0.64, 0.48, fy) * smoothstep(0.10, 0.22, fy) * notCenterGroin;
    return [
      px + swayX * hipW + legSoftX + pokeX * pokeGate,
      py + crouchY * hipW + legStretchY + legSoftY + pokeY * pokeGate,
    ];
  }
  if (mode === 5) {
    // jaw_open + pseudo-visemes
    const open = deformParams[0];
    const maxDrop = deformParams[1];
    const mouthWidth = deformParams[2] || 0;
    const cornerLift = deformParams[3] || 0;
    const w = smoothstep(0.36, 0.90, fy);
    const cornerX = smoothstep(0.14, 0.42, Math.abs(fx - 0.5));
    const cornerY = smoothstep(0.36, 0.58, fy) * smoothstep(0.96, 0.68, fy);
    const narrowX = (px - pivotPx[0]) * ((mouthWidth - open * 0.035) * w);
    const dropY = open * maxDrop * w - cornerLift * 7.0 * cornerX * cornerY;
    return [px + narrowX, py + dropY];
  }
  if (mode === 6) {
    // neck_soft
    const coreX = smoothstep(0.28, 0.40, fx) * smoothstep(0.72, 0.60, fx);
    const coreY = smoothstep(0.05, 0.24, fy) * smoothstep(0.86, 0.56, fy);
    const coreZone = coreX * coreY;

    const followY = smoothstep(0.58, 0.10, fy);
    const followX = smoothstep(0.18, 0.31, fx) * smoothstep(0.82, 0.69, fx);
    const upperFollow = followY * followX;

    const headPivotX = canvasSize[0] * 0.5;
    const headPivotY = canvasSize[1] * 0.1648;
    const rx = px - headPivotX;
    const ry = py - headPivotY;
    const a = deformParams[2] * upperFollow;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const rotX = headPivotX + (rx * c - ry * s);
    const rotY = headPivotY + (rx * s + ry * c);
    const bridgeX = (rotX - px) + deformParams[0] * upperFollow;
    const bridgeY = (rotY - py) + deformParams[1] * upperFollow;

    return [
      px + bridgeX + (softJiggle[0] * coreZone + pokeX * coreZone) * softW,
      py + bridgeY + (softJiggle[1] * coreZone + pokeY * coreZone) * softW,
    ];
  }
  if (mode === 7) {
    // eyelid_curve
    const smileArch = deformParams[0];
    const centerX = Math.sin(clamp(fx, 0.0, 1.0) * 3.14159);
    const lowerEdge = smoothstep(0.35, 1.0, fy);
    const archY = -smileArch * 4.5 * centerX * centerX * lowerEdge;
    return [px, py + archY];
  }
  if (mode === 8) {
    // wing_flap
    const flapAngle = deformParams[0];
    const tipLag = deformParams[1];
    const foldAmt = deformParams[2];
    const sideSign = deformParams[3] || 1.0;
    const rx = px - pivotPx[0];
    const ry = py - pivotPx[1];
    const spanDist = Math.max(0.0, rx * sideSign);
    const spanT = clamp(spanDist / 680.0, 0.0, 1.0);
    const rootLock = smoothstep(0.03, 0.24, spanT);
    const rotA = (flapAngle * spanT + tipLag * spanT * spanT) * rootLock * sideSign;
    const c = Math.cos(rotA);
    const s = Math.sin(rotA);
    const rpx = pivotPx[0] + (rx * c - ry * s);
    const rpy = pivotPx[1] + (rx * s + ry * c);
    const foldIn = -rx * (foldAmt * 0.12) * rootLock;
    const foldDrop = foldAmt * 26.0 * spanT * rootLock;
    return [rpx + foldIn, rpy + foldDrop];
  }
  if (mode === 9) {
    // brow_ridge
    const mood = clamp(deformParams[0], -1.4, 1.5);
    const lidPress = clamp(deformParams[1], 0.0, 1.0);
    const smileArch = clamp(deformParams[2], 0.0, 1.0);
    const sideSign = deformParams[3] >= 0.0 ? 1.0 : -1.0;
    const outerDropPx = clamp(Math.abs(deformParams[3]) - 1.0, 0.0, 14.0);

    const uInner = sideSign > 0.0 ? 1.0 - fx : fx;
    const innerW = smoothstep(0.14, 0.86, uInner);
    const archW = Math.sin(clamp((uInner - 0.12) / 0.76, 0.0, 1.0) * 3.14159265);
    const upperCrest = smoothstep(0.60, 0.24, fy);
    const furrowVert = mix(0.28, 1.0, upperCrest);
    const furrow = Math.max(mood, 0.0);
    const raise = Math.max(-mood, 0.0);
    const outerTipW = smoothstep(0.62, 0.16, uInner) * mix(0.25, 1.0, upperCrest);
    const raiseEase = clamp(raise * 0.50 + smileArch * 0.25, 0.0, 0.42);
    const staticOuterY = outerDropPx * (1.0 - raiseEase) * outerTipW;

    const raiseY = -raise * (4.6 * archW + 2.4 * innerW + 1.0 * (1.0 - innerW)) * upperCrest;
    const raiseX = sideSign * raise * 1.2 * innerW * upperCrest;

    const smileY = -smileArch * 2.0 * archW * upperCrest;

    const furrowY = furrow * (10.5 * innerW + 3.2 * archW - 2.6 * (1.0 - innerW)) * furrowVert;
    const furrowX = -sideSign * furrow * 3.4 * innerW * furrowVert;

    const lidVert = mix(0.35, 1.0, upperCrest);
    const lidY = lidPress * 4.2 * (0.45 + 0.55 * archW) * lidVert;

    return [px + furrowX + raiseX, py + staticOuterY + raiseY + smileY + furrowY + lidY];
  }
  return [px, py];
}

function buildGridMesh(manifest, def, sampleMap) {
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;
  const bb = def.bbox;
  const cols = def.mesh?.cols || 2;
  const rows = def.mesh?.rows || 2;
  const x0 = Math.max(0, bb[0] - MESH_PAD);
  const y0 = Math.max(0, bb[1] - MESH_PAD);
  const x1 = Math.min(cw, bb[2] + MESH_PAD);
  const y1 = Math.min(ch, bb[3] + MESH_PAD);

  const verts = [];
  for (let r = 0; r <= rows; r++) {
    const fy = r / rows;
    const py = y0 + (y1 - y0) * fy;
    for (let c = 0; c <= cols; c++) {
      const fx = c / cols;
      const px = x0 + (x1 - x0) * fx;
      const sw = sampleMap ? sampleMuscleSoftness(manifest, sampleMap, px, py, def.id) : 0.0;
      verts.push({ px, py, fx, fy, sw });
    }
  }

  const tris = [];
  const stride = cols + 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i0 = r * stride + c;
      const i1 = i0 + 1;
      const i2 = i0 + stride;
      const i3 = i2 + 1;
      tris.push([i0, i1, i2], [i1, i3, i2]);
    }
  }

  const restAreas = tris.map(([a, b, c]) => {
    const p0 = verts[a];
    const p1 = verts[b];
    const p2 = verts[c];
    return (p1.px - p0.px) * (p2.py - p0.py) - (p2.px - p0.px) * (p1.py - p0.py);
  });

  const tCfgRaw = manifest.rigConfig?.tail || {};
  const tbRaw = tCfgRaw.bellyBulge;
  const tailCfg = {
    axis: Array.isArray(tCfgRaw.axis) && tCfgRaw.axis.length === 2 ? tCfgRaw.axis : [0.921728, 0.387837],
    segLen: typeof tCfgRaw.segLength === "number" ? tCfgRaw.segLength : 280.0,
    bellyBulge: tbRaw && Number(tbRaw.px) > 0
      ? [Number(tbRaw.px), Number(tbRaw.centerX) || 0.58, Math.max(0.05, Number(tbRaw.radiusX) || 0.30), Number(tbRaw.startY) || 0.70]
      : null,
  };

  const tzRaw = manifest.rigConfig?.torsoSoftZones;
  const torsoZones = Array.isArray(tzRaw) && tzRaw.length === 4 ? tzRaw.map(Number) : [0.18, 0.30, 0.62, 0.38];

  return {
    def,
    mode: DEFORM_MODE_MAP[def.mesh?.mode || "rigid"] ?? 0,
    pivotPx: [def.pivot[0] * cw, def.pivot[1] * ch],
    tailCfg,
    torsoZones,
    verts,
    tris,
    restAreas,
  };
}

function evalMeshQuality(mesh, canvasSize, pose, uniformSoftOverride = null) {
  const { mode, pivotPx, tailCfg, torsoZones, verts, tris, restAreas } = mesh;
  const dp = pose.deformParams || [0, 0, 0, 0];
  const sj = pose.softJiggle || [0, 0, 0, 0];
  const sjAux = pose.softJiggleAux || [0, 0, 0, 0];
  const ps = pose.pelvisSoft || [0, 0];
  const si = pose.softImpulse || [0, 0, 0.5, 0.5];

  const out = new Array(verts.length);
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i];
    const sw = uniformSoftOverride === null ? v.sw : uniformSoftOverride;
    out[i] = applyLocalDeform(mode, v.px, v.py, v.fx, v.fy, sw, pivotPx, canvasSize, dp, sj, sjAux, ps, si, tailCfg, torsoZones);
  }

  let inverted = 0;
  let minRatio = Infinity;
  let worstTri = -1;
  for (let t = 0; t < tris.length; t++) {
    const [a, b, c] = tris[t];
    const p0 = out[a];
    const p1 = out[b];
    const p2 = out[c];
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
    const area0 = restAreas[t];
    const ratio = area / area0;
    if (area <= 0 || area * area0 <= 0) {
      inverted++;
    }
    if (ratio < minRatio) {
      minRatio = ratio;
      worstTri = t;
    }
  }
  return { inverted, minRatio, worstTri };
}

function createMockEngine(manifest) {
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;
  const layers = [...manifest.layers]
    .sort((a, b) => a.z - b.z)
    .map((def) => ({
      def,
      id: def.id,
      parentId: def.parent,
      pivotPx: [def.pivot[0] * cw, def.pivot[1] * ch],
      deformMode: DEFORM_MODE_MAP[def.mesh?.mode || "rigid"] ?? 0,
      pose: {
        tx: 0,
        ty: 0,
        rot: 0,
        sx: 1,
        sy: 1,
        opacity: 1,
        tint: [1, 1, 1],
        intensity: 1,
        bloom: 0,
        blush: 0,
        deformParams: [0, 0, 0, 0],
        softJiggle: [0, 0, 0, 0],
        softJiggleAux: [0, 0, 0, 0],
        pelvisSoft: [0, 0],
        softImpulse: [0, 0, 0.5, 0.5],
      },
    }));
  const layerMap = new Map(layers.map((l) => [l.id, l]));
  return {
    manifest,
    canvasWidth: cw,
    canvasHeight: ch,
    layers,
    layerMap,
    vfx: {
      update() {},
      burstErrorFault() {},
      burstDoneSparkles() {},
      burstWaitingPrompt() {},
      spawnHappySparkle() {},
    },
  };
}

function makeHit(manifest, layerId, zone, material, fracX, fracY) {
  const def = manifest.layers.find((l) => l.id === layerId);
  const bb = def.bbox;
  const pad = MESH_PAD;
  const bx0 = Math.max(0, bb[0] - pad);
  const by0 = Math.max(0, bb[1] - pad);
  const bx1 = Math.min(manifest.canvas.width, bb[2] + pad);
  const by1 = Math.min(manifest.canvas.height, bb[3] + pad);
  const x = bx0 + (bx1 - bx0) * fracX;
  const y = by0 + (by1 - by0) * fracY;
  return {
    zone,
    layerId,
    material,
    x,
    y,
    normX: x / manifest.canvas.width,
    normY: y / manifest.canvas.height,
    fracX,
    fracY,
  };
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

function snapshotRigPoses(rig) {
  const snap = {};
  for (const l of rig.engine.layers) {
    const p = l.pose;
    snap[l.id] = {
      tx: p.tx,
      ty: p.ty,
      rot: p.rot,
      sx: p.sx,
      sy: p.sy,
      opacity: p.opacity,
      intensity: p.intensity,
      bloom: p.bloom,
      blush: p.blush,
      deformParams: [...p.deformParams],
      softJiggle: [...p.softJiggle],
      softJiggleAux: [...(p.softJiggleAux || [0, 0, 0, 0])],
      pelvisSoft: [...p.pelvisSoft],
      softImpulse: [...p.softImpulse],
    };
  }
  return snap;
}

function runSuite1A(manifest, meshes, canvasSize) {
  const states = Object.keys(manifest.states);
  const physVals = [1.0, 1.5];
  const gazes = [-1, 0, 1];
  const hasSplitLegs = manifest.layers.some((l) => l.id === "pelvis_base");
  const pokeTargets = [
    ["torso_base", "chest", "muscle", 0.38, 0.35],
    ["torso_base", "chest", "muscle", 0.62, 0.35],
    ["torso_base", "abs", "muscle", 0.50, 0.58],
    ["torso_base", "pelvis", "muscle", 0.50, 0.85],
    [hasSplitLegs ? "pelvis_base" : "legs_base", "pelvis", "muscle", 0.50, 0.55],
    [hasSplitLegs ? "leg_right" : "legs_base", "thighs", "muscle", 0.45, 0.36],
    ["arm_left", "arm_left", "muscle", 0.50, 0.35],
    ["arm_right", "arm_right", "muscle", 0.50, 0.35],
    ["neck_collar", "neck", "muscle", 0.50, 0.45],
    ["tail_back", "tail", "tail", 0.78, 0.55],
  ];

  let checks = 0;
  let totalInverted = 0;
  let worstRatio = Infinity;
  let worstDetail = "";
  let maxRigSeamErr = 0;

  for (const phys of physVals) {
    for (const gaze of gazes) {
      const engine = createMockEngine(manifest);
      const rig = new MechaSharkRig(engine, manifest, { seed: 1337 });
      rig.overrides.physicsStrength = phys;
      rig.overrides.gazeX = gaze;
      rig.overrides.gazeY = gaze === 0 ? 0 : gaze * 0.6;

      for (const st of states) {
        rig.setState(st, { forceEffects: true });
        for (let f = 0; f < 18; f++) {
          if (f === 4) {
            const pt = pokeTargets[(states.indexOf(st) + Math.max(0, gaze + 1)) % pokeTargets.length];
            const hit = makeHit(manifest, pt[0], pt[1], pt[2], pt[3], pt[4]);
            rig.handlePoke(hit, gaze * 12, f % 2 === 0 ? 18 : -18);
          }
          rig.update(1 / 60, 1 / 60);

          for (const mesh of meshes) {
            const layer = engine.layerMap.get(mesh.def.id);
            const q = evalMeshQuality(mesh, canvasSize, layer.pose, null);
            checks++;
            totalInverted += q.inverted;
            if (q.minRatio < worstRatio) {
              worstRatio = q.minRatio;
              worstDetail = `${mesh.def.id} state=${st} phys=${phys} gaze=${gaze} f=${f} tri=${q.worstTri}`;
            }
          }

          // Check live socket seam weld error
          const torsoLayer = engine.layerMap.get("torso_base");
          const tp = torsoLayer.pose.deformParams;
          const sockets = manifest.rigConfig.sockets;
          const [expShLX, expShLY] = evalTorsoDeform(
            sockets.shoulderLeft[0],
            sockets.shoulderLeft[1],
            torsoLayer,
            tp[0],
            tp[1],
            tp[2]
          );
          const [expShRX, expShRY] = evalTorsoDeform(
            sockets.shoulderRight[0],
            sockets.shoulderRight[1],
            torsoLayer,
            tp[0],
            tp[1],
            tp[2]
          );
          const [expNkX, expNkY] = evalTorsoDeform(
            sockets.neck[0],
            sockets.neck[1],
            torsoLayer,
            tp[0],
            tp[1],
            tp[2]
          );
          const armL = engine.layerMap.get("arm_left").pose;
          const armR = engine.layerMap.get("arm_right").pose;
          const neck = engine.layerMap.get("neck_collar").pose;
          const armLift = rig._smoothArmLiftY;
          const expectedShakeX =
            st === "error"
              ? Math.sin(rig.time * 38.0) * 5.0 * Math.exp(-rig.stateTime * 1.3) + rig.springs.recoil.x * 5.0 * phys
              : rig.springs.recoil.x * 3.2 * phys;
          maxRigSeamErr = Math.max(
            maxRigSeamErr,
            Math.hypot(armL.tx - expShLX, armL.ty - (expShLY + armLift)),
            Math.hypot(armR.tx - expShRX, armR.ty - (expShRY + armLift)),
            Math.hypot(neck.tx - (expNkX + expectedShakeX * 0.2), neck.ty - expNkY)
          );
        }
      }
    }
  }

  assert(
    totalInverted === 0,
    `[Suite 1A] Inverted triangles detected: ${totalInverted} (worst=${worstRatio.toFixed(3)} at ${worstDetail})`
  );
  assert(
    worstRatio >= MIN_AREA_RATIO,
    `[Suite 1A] Area collapse below ${MIN_AREA_RATIO}: ${worstRatio.toFixed(3)} at ${worstDetail}`
  );
  assert(
    maxRigSeamErr <= MAX_SEAM_ERROR_PX,
    `[Suite 1A] Rig socket seam error ${maxRigSeamErr.toFixed(5)} px > ${MAX_SEAM_ERROR_PX} px`
  );

  return { checks, totalInverted, worstRatio, worstDetail, maxRigSeamErr };
}

function runSuite1B(meshes, canvasSize) {
  const byId = new Map(meshes.map((m) => [m.def.id, m]));
  const extremeConfigs = {
    torso_base: () => {
      const out = [];
      for (const breath of [0, 1.35]) {
        for (const lean of [-0.06, 0.06]) {
          for (const chestPuff of [-0.45, 0.45]) {
            for (const sj of [-16, 16]) {
              for (const ps of [-16, 16]) {
                for (const imp of [-15, 15]) {
                  out.push({
                    deformParams: [breath, lean, chestPuff, 0],
                    softJiggle: [sj, -sj, -sj, sj],
                    softJiggleAux: [-sj, sj, 0, 0],
                    pelvisSoft: [ps, -ps],
                    softImpulse: [imp, -imp, 0.5, 0.45],
                  });
                }
              }
            }
          }
        }
      }
      return out;
    },
    legs_base: () => {
      const out = [];
      for (const sway of [-20, 20]) {
        for (const crouch of [-12, 18]) {
          for (const sj of [-16, 16]) {
            for (const imp of [-15, 15]) {
              out.push({
                deformParams: [sway, crouch, 0, 0],
                softJiggle: [sj, -sj, -sj, sj],
                softJiggleAux: [sj, -sj, 0, 0],
                pelvisSoft: [0, 0],
                softImpulse: [imp, -imp, 0.35, 0.42],
              });
            }
          }
        }
      }
      return out;
    },
    pelvis_base: () => {
      const out = [];
      for (const sj of [-16, 16]) {
        for (const imp of [-15, 15]) {
          out.push({
            deformParams: [0, 0, 0, 2.0],
            softJiggle: [sj, -sj, 0, 0],
            softJiggleAux: [0, 0, 0, 0],
            pelvisSoft: [0, 0],
            softImpulse: [imp, -imp, 0.5, 0.6],
          });
        }
      }
      return out;
    },
    leg_left: () => {
      const out = [];
      for (const sway of [-24, 24]) {
        for (const crouch of [-12, 34]) {
          for (const sj of [-16, 16]) {
            for (const imp of [-15, 15]) {
              out.push({
                deformParams: [sway, crouch, 0, 1.0],
                softJiggle: [0, 0, sj, -sj],
                softJiggleAux: [0, 0, 0, 0],
                pelvisSoft: [0, 0],
                softImpulse: [imp, -imp, 0.45, 0.38],
              });
            }
          }
        }
      }
      return out;
    },
    leg_right: () => {
      const out = [];
      for (const sway of [-24, 24]) {
        for (const crouch of [-12, 34]) {
          for (const sj of [-16, 16]) {
            for (const imp of [-15, 15]) {
              out.push({
                deformParams: [sway, crouch, 0, 1.0],
                softJiggle: [0, 0, sj, -sj],
                softJiggleAux: [0, 0, 0, 0],
                pelvisSoft: [0, 0],
                softImpulse: [imp, -imp, 0.45, 0.38],
              });
            }
          }
        }
      }
      return out;
    },
    arm_left: () => {
      const out = [];
      for (const lag of [-0.15, 0.15]) {
        for (const sj of [-14, 14]) {
          for (const imp of [-15, 15]) {
            out.push({
              deformParams: [lag, 0, 0, 0],
              softJiggle: [sj, -sj, 0, 0],
              pelvisSoft: [0, 0],
              softImpulse: [imp, -imp, 0.5, 0.35],
            });
          }
        }
      }
      return out;
    },
    arm_right: () => {
      const out = [];
      for (const lag of [-0.15, 0.15]) {
        for (const sj of [-14, 14]) {
          for (const imp of [-15, 15]) {
            out.push({
              deformParams: [lag, 0, 0, 0],
              softJiggle: [sj, -sj, 0, 0],
              pelvisSoft: [0, 0],
              softImpulse: [imp, -imp, 0.5, 0.35],
            });
          }
        }
      }
      return out;
    },
    neck_collar: () => {
      const out = [];
      for (const tx of [-6, 6]) {
        for (const ty of [-5, 12]) {
          for (const tilt of [-0.14, 0.14]) {
            for (const sj of [-9, 10]) {
              for (const imp of [-15, 15]) {
                out.push({
                  deformParams: [tx, ty, tilt, 0],
                  softJiggle: [sj, sj, 0, 0],
                  pelvisSoft: [0, 0],
                  softImpulse: [imp, -imp, 0.5, 0.45],
                });
              }
            }
          }
        }
      }
      return out;
    },
    tail_back: () => {
      const out = [];
      for (const a0 of [-0.24, 0.24]) {
        for (const a1 of [-0.26, 0.26]) {
          for (const a2 of [-0.28, 0.28]) {
            out.push({
              deformParams: [a0, a1, a2, 0],
              softJiggle: [0, 0, 0, 0],
              pelvisSoft: [0, 0],
              softImpulse: [0, 0, 0.5, 0.5],
            });
          }
        }
      }
      return out;
    },
    jaw_lower: () => [
      { deformParams: [0.0, 32.0, -0.08, -1.0] },
      { deformParams: [0.0, 32.0, 0.07, 1.0] },
      { deformParams: [1.1, 32.0, -0.08, -1.0] },
      { deformParams: [1.1, 32.0, 0.07, 1.0] },
    ],
    mouth_inner: () => [
      { deformParams: [0.0, 22.0, -0.08, -1.0] },
      { deformParams: [1.1, 22.0, 0.07, 1.0] },
    ],
    eyelid_l: () => [
      { deformParams: [0.0, 0, 0, 0] },
      { deformParams: [1.0, 0, 0, 0] },
    ],
    eyelid_r: () => [
      { deformParams: [0.0, 0, 0, 0] },
      { deformParams: [1.0, 0, 0, 0] },
    ],
  };

  let checks = 0;
  let totalInverted = 0;
  let worstRealRatio = Infinity;
  let worstRealDetail = "";
  let worstUniformRatio = Infinity;
  let worstUniformDetail = "";
  const perLayer = {};

  for (const [id, gen] of Object.entries(extremeConfigs)) {
    const mesh = byId.get(id);
    if (!mesh) continue;
    const poses = gen();
    let layerMinReal = Infinity;
    let layerInvReal = 0;
    let layerMinUni = Infinity;
    let layerInvUni = 0;

    for (let i = 0; i < poses.length; i++) {
      const p = poses[i];
      const qReal = evalMeshQuality(mesh, canvasSize, p, null);
      const qUni = evalMeshQuality(mesh, canvasSize, p, 1.0);
      checks++;
      layerInvReal += qReal.inverted;
      layerInvUni += qUni.inverted;
      totalInverted += qReal.inverted;
      if (qReal.minRatio < layerMinReal) layerMinReal = qReal.minRatio;
      if (qUni.minRatio < layerMinUni) layerMinUni = qUni.minRatio;
      if (qReal.minRatio < worstRealRatio) {
        worstRealRatio = qReal.minRatio;
        worstRealDetail = `${id} case=${i} tri=${qReal.worstTri} dp=${JSON.stringify(p.deformParams)} sj=${JSON.stringify(p.softJiggle)} imp=${JSON.stringify(p.softImpulse)}`;
      }
      if (qUni.minRatio < worstUniformRatio) {
        worstUniformRatio = qUni.minRatio;
        worstUniformDetail = `${id} case=${i} tri=${qUni.worstTri}`;
      }
    }
    perLayer[id] = { cases: poses.length, layerInvReal, layerMinReal, layerInvUni, layerMinUni };
  }

  assert(
    totalInverted === 0,
    `[Suite 1B] Inverted triangles (real aSoftWeight): ${totalInverted} (worst=${worstRealRatio.toFixed(3)} at ${worstRealDetail})`
  );
  assert(
    worstRealRatio >= MIN_AREA_RATIO,
    `[Suite 1B] Area ratio below ${MIN_AREA_RATIO} (real aSoftWeight): ${worstRealRatio.toFixed(3)} at ${worstRealDetail}`
  );

  return { checks, totalInverted, worstRealRatio, worstRealDetail, worstUniformRatio, worstUniformDetail, perLayer };
}

function runSuite2Seams(manifest) {
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;
  const torsoDef = manifest.layers.find((l) => l.id === "torso_base");
  const legsDef = manifest.layers.find((l) => l.id === "legs_base");
  const legLeftDef = manifest.layers.find((l) => l.id === "leg_left");
  const torsoLayer = {
    def: torsoDef,
    pivotPx: [torsoDef.pivot[0] * cw, torsoDef.pivot[1] * ch],
  };
  const refLegDef = legsDef || legLeftDef;
  const legsPivot = [refLegDef.pivot[0] * cw, refLegDef.pivot[1] * ch];
  const sockets = manifest.rigConfig.sockets;
  let maxErr = 0;

  for (const breath of [0, 0.5, 1.0, 1.35]) {
    for (const lean of [-0.06, 0, 0.06]) {
      for (const puff of [-0.45, 0, 0.45]) {
        for (const key of ["shoulderLeft", "shoulderRight", "neck"]) {
          const [sx, sy] = sockets[key];
          const [ex, ey] = evalTorsoDeform(sx, sy, torsoLayer, breath, lean, puff);
          const bb = torsoDef.bbox;
          const x0 = Math.max(0, bb[0] - MESH_PAD);
          const y0 = Math.max(0, bb[1] - MESH_PAD);
          const x1 = Math.min(cw, bb[2] + MESH_PAD);
          const y1 = Math.min(ch, bb[3] + MESH_PAD);
          const fx = (sx - x0) / Math.max(1, x1 - x0);
          const fy = (sy - y0) / Math.max(1, y1 - y0);
          const [gx, gy] = applyLocalDeform(
            1,
            sx,
            sy,
            fx,
            fy,
            0.0,
            torsoLayer.pivotPx,
            [cw, ch],
            [breath, lean, puff, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0],
            [0, 0, 0.5, 0.5]
          );
          const err = Math.hypot((gx - sx) - ex, (gy - sy) - ey);
          if (err > maxErr) maxErr = err;
        }
      }
    }
  }

  // Verify legs_anchor upper hip border matches pelvis/torso (hipSwayPx, crouchPx) 100%
  const lbb = refLegDef.bbox;
  const ly0 = Math.max(0, lbb[1] - MESH_PAD);
  const ly1 = Math.min(ch, lbb[3] + MESH_PAD);
  const legModeFlag = legsDef ? 0.0 : 1.0;
  const topFracs = legsDef ? [0.0, 0.18, 0.36] : [0.0, 0.12, 0.24];
  for (const sway of [-18, 0, 18]) {
    for (const crouch of [-10, 0, 16]) {
      for (const fy of topFracs) {
        const py = ly0 + (ly1 - ly0) * fy;
        const [gx, gy] = applyLocalDeform(
          4,
          cw * 0.5,
          py,
          0.5,
          fy,
          0.0,
          legsPivot,
          [cw, ch],
          [sway, crouch, 0, legModeFlag],
          [0, 0, 0, 0],
          [0, 0, 0, 0],
          [0, 0],
          [0, 0, 0.5, 0.5]
        );
        const err = Math.hypot((gx - cw * 0.5) - sway, (gy - py) - crouch);
        if (err > maxErr) maxErr = err;
      }
    }
  }

  assert(maxErr <= MAX_SEAM_ERROR_PX, `[Suite 2] Max seam error ${maxErr.toFixed(6)} px > ${MAX_SEAM_ERROR_PX} px`);
  return { maxErr };
}

function runSuite3Determinism(manifest) {
  const runSeeded = () => {
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 42 });
    const hit = makeHit(manifest, "torso_base", "chest", "muscle", 0.5, 0.32);
    rig.setState("error", { forceEffects: true });
    rig.handlePoke(hit, 0, 0);
    for (let i = 0; i < 60; i++) {
      rig.update(1 / 60, 1 / 60);
    }
    return { snap: snapshotRigPoses(rig), blinkTimer: rig.blinkTimer, randNext: rig._rand() };
  };

  const a = runSeeded();
  const b = runSeeded();
  assert(a.blinkTimer === b.blinkTimer, `[Suite 3] blinkTimer mismatch: ${a.blinkTimer} vs ${b.blinkTimer}`);
  assert(a.randNext === b.randNext, `[Suite 3] PRNG mismatch: ${a.randNext} vs ${b.randNext}`);
  assert(JSON.stringify(a.snap) === JSON.stringify(b.snap), "[Suite 3] Seeded rig poses are not bit-identical");

  // 60 fps (120 frames x 1/60s) vs 30 fps (60 frames x 1/30s) constant-target spring invariance
  const runFps = (frames, dt) => {
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 99 });
    rig.overrides.gazeX = 0.7;
    rig.overrides.gazeY = -0.3;
    rig.overrides.jaw = 0.65;
    rig.overrides.headTilt = 0.08;
    const hit = makeHit(manifest, "torso_base", "chest", "muscle", 0.42, 0.35);
    rig.handlePoke(hit, 10, 14);
    rig.springs.recoil.impulse(2.0);
    for (let i = 0; i < frames; i++) {
      rig.update(dt, dt);
    }
    return {
      headX: rig.springs.headX.x,
      headY: rig.springs.headY.x,
      recoil: rig.springs.recoil.x,
      jaw: rig.springs.jaw.x,
      pokeX: rig.pokeSprings.torso_base.sx.x,
      pokeY: rig.pokeSprings.torso_base.sy.x,
    };
  };

  const r60 = runFps(120, 1 / 60);
  const r30 = runFps(60, 1 / 30);
  let maxFpsDiff = 0;
  for (const key of Object.keys(r60)) {
    maxFpsDiff = Math.max(maxFpsDiff, Math.abs(r60[key] - r30[key]));
  }
  assert(
    maxFpsDiff < 1e-9,
    `[Suite 3] 60fps vs 30fps spring divergence ${maxFpsDiff.toExponential(3)} >= 1e-9`
  );
  return { maxFpsDiff };
}

function runSuite4StaggeredTiming(manifest) {
  const makeRig = () => {
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 7 });
    rig.blinkTimer = 100; // Suppress random blink during timing check
    return rig;
  };

  const base = makeRig();
  const poked = makeRig();
  const pelvisLayerId = manifest.layers.some((l) => l.id === "pelvis_base") ? "pelvis_base" : "legs_base";
  const pelvisHit = makeHit(manifest, pelvisLayerId, "pelvis", "muscle", 0.5, 0.45);
  poked.handlePoke(pelvisHit, 0, 12);

  // Frame 1 (16.7 ms): gaze lead active, brow/lid & jaw reaction delta === 0
  base.update(1 / 60, 1 / 60);
  poked.update(1 / 60, 1 / 60);
  const irisBase = base.engine.layerMap.get("eye_iris_l").pose;
  const irisPoked = poked.engine.layerMap.get("eye_iris_l").pose;
  const gazeDx1 = Math.hypot(irisPoked.tx - irisBase.tx, irisPoked.ty - irisBase.ty);
  const browDiff1 = Math.abs(poked.engine.layerMap.get("brow_l").pose.rot - base.engine.layerMap.get("brow_l").pose.rot);
  const lidDiff1 = Math.abs(poked.blinkValue - base.blinkValue);
  const jawDiff1 = Math.abs(poked.springs.jaw.x - base.springs.jaw.x);
  assert(gazeDx1 > 0.1, `[Suite 4] Frame 1 gaze lead too small: ${gazeDx1.toFixed(4)}`);
  assert(browDiff1 === 0 && lidDiff1 === 0 && jawDiff1 === 0, `[Suite 4] Frame 1 delayed channels fired early: brow=${browDiff1} lid=${lidDiff1} jaw=${jawDiff1}`);

  // Frame 4 (66.7 ms): brow & eyelid active, jaw reaction delta === 0
  for (let i = 0; i < 3; i++) {
    base.update(1 / 60, 1 / 60);
    poked.update(1 / 60, 1 / 60);
  }
  const browDiff4 = Math.abs(poked.engine.layerMap.get("brow_l").pose.rot - base.engine.layerMap.get("brow_l").pose.rot);
  const lidDiff4 = Math.abs(poked.blinkValue - base.blinkValue);
  const jawDiff4 = Math.abs(poked.springs.jaw.x - base.springs.jaw.x);
  assert(browDiff4 > 0 && lidDiff4 > 0, `[Suite 4] Frame 4 brow/lid did not engage: brow=${browDiff4} lid=${lidDiff4}`);
  assert(jawDiff4 === 0, `[Suite 4] Frame 4 jaw fired early: ${jawDiff4}`);

  // Frame 7 (116.7 ms): jaw active
  for (let i = 0; i < 3; i++) {
    base.update(1 / 60, 1 / 60);
    poked.update(1 / 60, 1 / 60);
  }
  const jawDiff7 = Math.abs(poked.springs.jaw.x - base.springs.jaw.x);
  assert(jawDiff7 > 0, `[Suite 4] Frame 7 jaw did not engage: ${jawDiff7}`);

  // Continuous handlePet every 30ms for 300ms: verify elapsed is preserved so brow/squint engage
  const petBase = makeRig();
  const petRig = makeRig();
  const headHit = makeHit(manifest, "head_base", "head", "armor", 0.5, 0.35);
  for (let i = 0; i < 10; i++) {
    petRig.handlePet(headHit, 6, 0);
    petBase.update(0.03, 0.03);
    petRig.update(0.03, 0.03);
  }
  const petBrowDiff = Math.abs(petRig.engine.layerMap.get("brow_l").pose.rot - petBase.engine.layerMap.get("brow_l").pose.rot);
  const petLidDiff = Math.abs(petRig.blinkValue - petBase.blinkValue);
  assert(petBrowDiff > 0.01 && petLidDiff > 0.05, `[Suite 4] Continuous pet failed to engage brow/lid: brow=${petBrowDiff.toFixed(4)} lid=${petLidDiff.toFixed(4)}`);

  return { gazeDx1, browDiff4, lidDiff4, jawDiff7, petBrowDiff, petLidDiff };
}

function getOpaqueXRange(img, y0, y1, x0, x1, threshold = 20) {
  let minX = Infinity;
  let maxX = -Infinity;
  for (let y = y0; y < y1; y++) {
    const row = y * img.width * 4;
    for (let x = x0; x < x1; x++) {
      if (img.rgba[row + x * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
  }
  return [minX, maxX];
}

function getEyeHoleXRange(headImg, scleraImg, y0, y1, x0, x1) {
  let minX = Infinity;
  let maxX = -Infinity;
  for (let y = y0; y < y1; y++) {
    const row = y * headImg.width * 4;
    for (let x = x0; x < x1; x++) {
      if (scleraImg.rgba[row + x * 4 + 3] > 20 && headImg.rgba[row + x * 4 + 3] < 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
  }
  return [minX, maxX];
}

function runSuite5YawAndBleed(manifest) {
  const headImg = loadLayerPng(manifest, "head_base");
  const scleraLImg = loadLayerPng(manifest, "eye_sclera_l");
  const scleraRImg = loadLayerPng(manifest, "eye_sclera_r");

  const sLBounds = getOpaqueXRange(scleraLImg, 220, 300, 920, 1010);
  const sRBounds = getOpaqueXRange(scleraRImg, 220, 300, 745, 830);
  const holeL = getEyeHoleXRange(headImg, scleraLImg, 220, 300, 920, 1010);
  const holeR = getEyeHoleXRange(headImg, scleraRImg, 220, 300, 745, 830);

  const settleAtGaze = (gazeX) => {
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 5 });
    rig.overrides.gazeX = gazeX;
    for (let i = 0; i < 240; i++) {
      rig.update(1 / 60, 1 / 60);
    }
    return engine;
  };

  const e0 = settleAtGaze(0.0);
  const ePos = settleAtGaze(1.0);
  const eNeg = settleAtGaze(-1.0);

  for (const id of ["eye_sclera_l", "eye_sclera_r", "eye_iris_l", "eye_iris_r", "brow_l", "brow_r"]) {
    const sx0 = e0.layerMap.get(id).pose.sx;
    assert(Math.abs(sx0 - 1.0) < 1e-3, `[Suite 5] Expected ${id}.sx == 1.0 at gazeX=0, got ${sx0}`);
  }

  // Far shrink / near expand symmetry checks
  assert(ePos.layerMap.get("eye_sclera_l").pose.sx < 1.0, "[Suite 5] eye_sclera_l should shrink at gazeX=+1");
  assert(ePos.layerMap.get("eye_sclera_r").pose.sx > 1.0, "[Suite 5] eye_sclera_r should expand at gazeX=+1");
  assert(ePos.layerMap.get("eye_iris_l").pose.sx < ePos.layerMap.get("eye_iris_r").pose.sx, "[Suite 5] eye_iris_l should be narrower than eye_iris_r at gazeX=+1");
  assert(ePos.layerMap.get("brow_l").pose.sx < ePos.layerMap.get("brow_r").pose.sx, "[Suite 5] brow_l should be narrower than brow_r at gazeX=+1");

  assert(eNeg.layerMap.get("eye_sclera_r").pose.sx < 1.0, "[Suite 5] eye_sclera_r should shrink at gazeX=-1");
  assert(eNeg.layerMap.get("eye_sclera_l").pose.sx > 1.0, "[Suite 5] eye_sclera_l should expand at gazeX=-1");
  assert(eNeg.layerMap.get("eye_iris_r").pose.sx < eNeg.layerMap.get("eye_iris_l").pose.sx, "[Suite 5] eye_iris_r should be narrower than eye_iris_l at gazeX=-1");
  assert(eNeg.layerMap.get("brow_r").pose.sx < eNeg.layerMap.get("brow_l").pose.sx, "[Suite 5] brow_r should be narrower than brow_l at gazeX=-1");

  let minBleedMargin = Infinity;
  for (const [label, eng] of [["gaze=-1", eNeg], ["gaze=0", e0], ["gaze=+1", ePos]]) {
    const sL = eng.layerMap.get("eye_sclera_l");
    const sR = eng.layerMap.get("eye_sclera_r");
    const xformX = (layer, x) => layer.pivotPx[0] + layer.pose.tx + (x - layer.pivotPx[0]) * layer.pose.sx;

    const lMin = xformX(sL, sLBounds[0]);
    const lMax = xformX(sL, sLBounds[1]);
    const rMin = xformX(sR, sRBounds[0]);
    const rMax = xformX(sR, sRBounds[1]);

    const margins = [
      holeL[0] - lMin,
      lMax - holeL[1],
      holeR[0] - rMin,
      rMax - holeR[1],
    ];
    for (const m of margins) {
      if (m < minBleedMargin) minBleedMargin = m;
    }
    assert(
      lMin <= holeL[0] && lMax >= holeL[1],
      `[Suite 5] eye_sclera_l gap at ${label}: sclera=[${lMin.toFixed(2)}, ${lMax.toFixed(2)}] hole=[${holeL[0]}, ${holeL[1]}]`
    );
    assert(
      rMin <= holeR[0] && rMax >= holeR[1],
      `[Suite 5] eye_sclera_r gap at ${label}: sclera=[${rMin.toFixed(2)}, ${rMax.toFixed(2)}] hole=[${holeR[0]}, ${holeR[1]}]`
    );
  }

  return {
    holeL,
    holeR,
    minBleedMargin,
    posIrisCombinedL: ePos.layerMap.get("eye_sclera_l").pose.sx * ePos.layerMap.get("eye_iris_l").pose.sx,
    posIrisCombinedR: ePos.layerMap.get("eye_sclera_r").pose.sx * ePos.layerMap.get("eye_iris_r").pose.sx,
  };
}

function runSuite6PhaseB(manifest) {
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;

  // 1) P2-5: Independent L/R chest & thigh springs + reverse torso acceleration inertia
  const eChest = createMockEngine(manifest);
  const rChest = new MechaSharkRig(eChest, manifest, { seed: 11 });
  const leftChestHit = makeHit(manifest, "torso_base", "chest", "muscle", 0.65, 0.34); // normX > 0.5 -> char Left
  rChest.handlePoke(leftChestHit, 0, 18);
  rChest.update(1 / 60, 1 / 60);
  rChest.update(1 / 60, 1 / 60);
  const chestL = Math.abs(rChest.springs.chestLSoftY.x);
  const chestR = Math.abs(rChest.springs.chestRSoftY.x);
  assert(chestL > chestR * 3.0, `[Suite 6] Left chest poke should dominate L vs R: L=${chestL.toFixed(3)}, R=${chestR.toFixed(3)}`);

  const eThigh = createMockEngine(manifest);
  const rThigh = new MechaSharkRig(eThigh, manifest, { seed: 12 });
  const rightLegId = manifest.layers.some((l) => l.id === "leg_right") ? "leg_right" : "legs_base";
  const rightThighHit = makeHit(manifest, rightLegId, "thighs", "muscle", 0.35, 0.38); // normX < 0.5 -> char Right
  rThigh.handlePoke(rightThighHit, 0, 18);
  rThigh.update(1 / 60, 1 / 60);
  rThigh.update(1 / 60, 1 / 60);
  const thighL = Math.abs(rThigh.springs.thighLSoftY.x);
  const thighR = Math.abs(rThigh.springs.thighRSoftY.x);
  assert(thighR > thighL * 3.0, `[Suite 6] Right thigh poke should dominate R vs L: R=${thighR.toFixed(3)}, L=${thighL.toFixed(3)}`);

  // 2) P2-6: 3-segment spine FK arc-length preservation & root lock
  const tailDef = manifest.layers.find((l) => l.id === "tail_back");
  const tailPivot = [tailDef.pivot[0] * cw, tailDef.pivot[1] * ch];
  const axisX = 0.921728;
  const axisY = 0.387837;
  const segL = 280.0;
  const testAngles = [0.22, -0.18, 0.25, 0];
  const evalSpine = (along) => {
    const px = tailPivot[0] + axisX * along;
    const py = tailPivot[1] + axisY * along;
    return applyLocalDeform(2, px, py, 0.5, 0.5, 0, tailPivot, [cw, ch], testAngles, [0, 0, 0, 0], [0, 0, 0, 0], [0, 0], [0, 0, 0.5, 0.5]);
  };
  const pRoot = evalSpine(-60);
  const rootDrift = Math.hypot(pRoot[0] - (tailPivot[0] - axisX * 60), pRoot[1] - (tailPivot[1] - axisY * 60));
  assert(rootDrift < 1e-4, `[Suite 6] Tail pelvic root drifted: ${rootDrift}`);
  const p0 = evalSpine(0);
  const p1 = evalSpine(segL);
  const p2 = evalSpine(2 * segL);
  const p3 = evalSpine(3 * segL);
  const len0 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  const len1 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  const len2 = Math.hypot(p3[0] - p2[0], p3[1] - p2[1]);
  const maxArcErr = Math.max(Math.abs(len0 - segL), Math.abs(len1 - segL), Math.abs(len2 - segL));
  assert(maxArcErr < 12.0, `[Suite 6] Tail spine arc-length drift too high: ${maxArcErr.toFixed(2)}px`);

  // 3) P2-7: Hangul/English pseudo-visemes + cornerLift + smileArch
  const evalViseme = (ch) => {
    const eng = createMockEngine(manifest);
    const rig = new MechaSharkRig(eng, manifest, { seed: 13 });
    rig.setState("responding");
    for (let i = 0; i < 12; i++) {
      rig.pushSpeechTextChar(ch);
      rig.update(1 / 60, 1 / 60);
    }
    const jp = eng.layerMap.get("jaw_lower").pose.deformParams;
    return { jaw: jp[0], width: jp[2], corner: jp[3] };
  };
  const vA = evalViseme("아");
  const vU = evalViseme("우");
  const vI = evalViseme("이");
  assert(vA.jaw > vI.jaw + 0.25, `[Suite 6] Viseme '아' jaw (${vA.jaw.toFixed(3)}) should exceed '이' (${vI.jaw.toFixed(3)})`);
  assert(vU.width < -0.04, `[Suite 6] Viseme '우' width should be negative, got ${vU.width.toFixed(4)}`);
  assert(vI.width > 0.04, `[Suite 6] Viseme '이' width should be positive, got ${vI.width.toFixed(4)}`);

  const eDone = createMockEngine(manifest);
  const rDone = new MechaSharkRig(eDone, manifest, { seed: 14 });
  rDone.setState("done");
  for (let i = 0; i < 45; i++) rDone.update(1 / 60, 1 / 60);
  const doneCorner = eDone.layerMap.get("jaw_lower").pose.deformParams[3];
  const doneArch = eDone.layerMap.get("eyelid_l").pose.deformParams[0];
  assert(doneCorner > 0.6 && doneArch > 0.7, `[Suite 6] Done smile too weak: corner=${doneCorner.toFixed(3)}, arch=${doneArch.toFixed(3)}`);

  const eErr = createMockEngine(manifest);
  const rErr = new MechaSharkRig(eErr, manifest, { seed: 15 });
  rErr.setState("error");
  for (let i = 0; i < 45; i++) rErr.update(1 / 60, 1 / 60);
  const errCorner = eErr.layerMap.get("jaw_lower").pose.deformParams[3];
  const errArch = eErr.layerMap.get("eyelid_l").pose.deformParams[0];
  assert(errCorner < -0.5 && errArch < 0.05, `[Suite 6] Error expression mismatch: corner=${errCorner.toFixed(3)}, arch=${errArch.toFixed(3)}`);

  // 4) Phase 7-2: Periodicity-gated tempo-locked audio reactive (music grooves smoothly even at 65% sens; root-led tail; speech stays calm; jaw & head drop untouched)
  const eAudBase = createMockEngine(manifest);
  const rAudBase = new MechaSharkRig(eAudBase, manifest, { seed: 16 });
  const eAudMusic = createMockEngine(manifest);
  const rAudMusic = new MechaSharkRig(eAudMusic, manifest, { seed: 16 });
  const eAudSpeech = createMockEngine(manifest);
  const rAudSpeech = new MechaSharkRig(eAudSpeech, manifest, { seed: 16 });
  rAudMusic.audioReactiveEnabled = true;
  rAudMusic.audioSensitivity = 0.65; // Default sensitivity (< 90%) must stay smooth without stuttering
  rAudSpeech.audioReactiveEnabled = true;
  rAudSpeech.audioSensitivity = 1.0;
  let audTorsoMax = 0;
  let audTailRootMax = 0;
  let audTailTipMax = 0;
  let audMusicRootAbsMax = 0;
  let audMusicTipAbsMax = 0;
  for (let i = 0; i < 60; i++) {
    // Simulate punchy bass kicks with quieter gaps between hits
    const isKick = i % 15 < 4;
    rAudMusic.setAudioBands(isKick ? 0.85 : 0.28, 0.52, 0.45, isKick ? 0.88 : 0.08, 0.85, 1.0);
    rAudSpeech.setAudioBands(0.35, 0.80, 0.40, 0.20, 0.10, 0.9);
    rAudBase.update(1 / 60, 1 / 60);
    rAudMusic.update(1 / 60, 1 / 60);
    rAudSpeech.update(1 / 60, 1 / 60);
    const audRootId = eAudMusic.layerMap.has("pelvis_base") ? "pelvis_base" : "torso_base";
    const td = Math.hypot(
      eAudMusic.layerMap.get(audRootId).pose.tx - eAudBase.layerMap.get(audRootId).pose.tx,
      eAudMusic.layerMap.get(audRootId).pose.ty - eAudBase.layerMap.get(audRootId).pose.ty
    );
    const tailMusicPose = eAudMusic.layerMap.get("tail_back").pose;
    const tailBasePose = eAudBase.layerMap.get("tail_back").pose;
    const rootd = Math.abs(tailMusicPose.rot - tailBasePose.rot);
    const tipd = Math.abs(tailMusicPose.deformParams[2] - tailBasePose.deformParams[2]);
    if (td > audTorsoMax) audTorsoMax = td;
    if (rootd > audTailRootMax) audTailRootMax = rootd;
    if (tipd > audTailTipMax) audTailTipMax = tipd;
    if (i >= 30) {
      const rAbs = Math.abs(tailMusicPose.rot);
      const tAbs = Math.abs(tailMusicPose.deformParams[2]);
      if (rAbs > audMusicRootAbsMax) audMusicRootAbsMax = rAbs;
      if (tAbs > audMusicTipAbsMax) audMusicTipAbsMax = tAbs;
    }
  }
  const audTorsoDiff = audTorsoMax;
  const audTailDiff = audTailRootMax;
  const audEyeDi = eAudMusic.layerMap.get("eye_iris_l").pose.intensity - eAudBase.layerMap.get("eye_iris_l").pose.intensity;
  const audHeadDy = Math.abs(eAudMusic.layerMap.get("head_base").pose.ty - eAudBase.layerMap.get("head_base").pose.ty);
  const audJawDiff = Math.abs(eAudMusic.layerMap.get("jaw_lower").pose.deformParams[0] - eAudBase.layerMap.get("jaw_lower").pose.deformParams[0]);
  assert(audTorsoDiff > 1.0 && audTailRootMax > 0.025 && audTailTipMax > 0.01 && audEyeDi > 0.08, `[Suite 6] Music rhythm response too weak at 65% sens: torso=${audTorsoDiff.toFixed(3)}, tailRoot=${audTailRootMax.toFixed(4)}, tailTip=${audTailTipMax.toFixed(4)}, eyeDi=${audEyeDi.toFixed(3)}`);
  assert(audMusicRootAbsMax > audMusicTipAbsMax, `[Suite 6] Tail bob must be root-led (|rot| > |a2|): root=${audMusicRootAbsMax.toFixed(4)}, tip=${audMusicTipAbsMax.toFixed(4)}`);
  assert(audHeadDy < 0.01, `[Suite 6] Head should not drop independently on bass: headDy=${audHeadDy.toFixed(4)}`);
  assert(audJawDiff === 0, `[Suite 6] Rhythm-only audio must not move jaw: jawDiff=${audJawDiff}`);

  const audSpeechRootId = eAudSpeech.layerMap.has("pelvis_base") ? "pelvis_base" : "torso_base";
  const speechTorsoDiff = Math.hypot(
    eAudSpeech.layerMap.get(audSpeechRootId).pose.tx - eAudBase.layerMap.get(audSpeechRootId).pose.tx,
    eAudSpeech.layerMap.get(audSpeechRootId).pose.ty - eAudBase.layerMap.get(audSpeechRootId).pose.ty
  );
  const speechTailDiff = Math.abs(
    eAudSpeech.layerMap.get("tail_back").pose.rot - eAudBase.layerMap.get("tail_back").pose.rot
  );
  const speechEyeDi = eAudSpeech.layerMap.get("eye_iris_l").pose.intensity - eAudBase.layerMap.get("eye_iris_l").pose.intensity;
  const speechJawDiff = Math.abs(eAudSpeech.layerMap.get("jaw_lower").pose.deformParams[0] - eAudBase.layerMap.get("jaw_lower").pose.deformParams[0]);
  assert(speechTorsoDiff < 0.05 && speechTailDiff < 0.005, `[Suite 6] Non-periodic speech must stay calm: torso=${speechTorsoDiff.toFixed(4)}, tail=${speechTailDiff.toFixed(4)}`);
  assert(speechEyeDi > 0.05 && speechJawDiff === 0, `[Suite 6] Speech attentive eye pulse/jaw check failed: eyeDi=${speechEyeDi.toFixed(3)}, jawDiff=${speechJawDiff}`);

  return { chestRatio: chestL / Math.max(1e-6, chestR), thighRatio: thighR / Math.max(1e-6, thighL), maxArcErr, vA, vU, vI, doneCorner, doneArch, errCorner, audTorsoDiff, audTailDiff, audEyeDi };
}

function runSuite7QaMatrix(manifest, meshes, canvasSize) {
  const states = Object.keys(manifest.states);
  const gazes = [-0.8, 0, 0.8];
  const runMatrix = () => {
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 1337 });
    const cells = [];
    let inverted = 0;
    let minRatio = Infinity;
    let maxHipSeamErr = 0;

    for (const st of states) {
      rig.setState(st);
      for (const gx of gazes) {
        rig.overrides.gazeX = gx;
        for (let i = 0; i < 45; i++) {
          rig.update(1 / 60, 1 / 60);
        }
        for (const mesh of meshes) {
          const layer = engine.layerMap.get(mesh.def.id);
          const q = evalMeshQuality(mesh, canvasSize, layer.pose, null);
          inverted += q.inverted;
          if (q.minRatio < minRatio) minRatio = q.minRatio;
        }
        const pelvisL = engine.layerMap.get("pelvis_base");
        let hipErr = 0;
        if (pelvisL) {
          const legLP = engine.layerMap.get("leg_left").pose.deformParams;
          const legRP = engine.layerMap.get("leg_right").pose.deformParams;
          const pp = pelvisL.pose;
          hipErr = Math.max(
            Math.hypot(pp.tx - legLP[0], pp.ty - legLP[1]),
            Math.hypot(pp.tx - legRP[0], pp.ty - legRP[1])
          );
        } else {
          const legsP = engine.layerMap.get("legs_base").pose.deformParams;
          const torsoP = engine.layerMap.get("torso_base").pose;
          hipErr = Math.hypot(torsoP.tx - legsP[0], torsoP.ty - legsP[1]);
        }
        if (hipErr > maxHipSeamErr) maxHipSeamErr = hipErr;

        cells.push({
          st,
          gx,
          jaw: Number(engine.layerMap.get("jaw_lower").pose.deformParams[0].toFixed(4)),
          scleraL: Number(engine.layerMap.get("eye_sclera_l").pose.sx.toFixed(4)),
          scleraR: Number(engine.layerMap.get("eye_sclera_r").pose.sx.toFixed(4)),
        });
      }
    }
    return { cells, inverted, minRatio, maxHipSeamErr };
  };

  const m1 = runMatrix();
  const m2 = runMatrix();
  assert(m1.inverted === 0, `[Suite 7] Matrix inverted triangles: ${m1.inverted}`);
  assert(m1.minRatio >= MIN_AREA_RATIO, `[Suite 7] Matrix minAreaRatio ${m1.minRatio.toFixed(3)} < ${MIN_AREA_RATIO}`);
  assert(m1.maxHipSeamErr <= MAX_SEAM_ERROR_PX, `[Suite 7] Matrix hip seam err ${m1.maxHipSeamErr.toFixed(5)}px > ${MAX_SEAM_ERROR_PX}px`);
  assert(JSON.stringify(m1.cells) === JSON.stringify(m2.cells), "[Suite 7] 27-pose matrix is not deterministic across runs");

  return { poses: m1.cells.length, inverted: m1.inverted, minRatio: m1.minRatio, maxHipSeamErr: m1.maxHipSeamErr };
}

function runSuite8MultiCharacters() {
  const regPath = path.join(ASSETS_DIR, "characters", "registry.json");
  if (!fs.existsSync(regPath)) return [];
  const reg = JSON.parse(fs.readFileSync(regPath, "utf-8"));
  const reports = [];
  for (const entry of reg.characters || []) {
    if (!entry || !entry.id || entry.id === "mecha_shark" || entry.manifest === "manifest.json") continue;
    const mPath = path.join(ASSETS_DIR, entry.manifest);
    const charBase = path.dirname(mPath);
    const manifest = JSON.parse(fs.readFileSync(mPath, "utf-8"));
    const canvasSize = [manifest.canvas.width, manifest.canvas.height];
    const deformableDefs = manifest.layers.filter((l) => (l.mesh?.mode || "rigid") !== "rigid");
    const meshes = deformableDefs.map((def) => {
      let sampleMap = null;
      if (def.mesh?.softMuscle && manifest.rigConfig?.features?.softMuscle !== false) {
        const img = loadLayerPng(manifest, def.id, charBase);
        sampleMap = buildSampleMap(img, def);
      }
      return buildGridMesh(manifest, def, sampleMap);
    });
    const mat = runSuite7QaMatrix(manifest, meshes, canvasSize);

    // Verify wing_flap & softMuscle invariants (0 when disabled, bounded when scaled)
    const engine = createMockEngine(manifest);
    const rig = new MechaSharkRig(engine, manifest, { seed: 777 });
    rig.setState("done");
    for (let i = 0; i < 45; i++) rig.update(1 / 60, 1 / 60);
    const torsoPose = engine.layerMap.get("torso_base")?.pose;
    const wingLPose = engine.layerMap.get("wing_left")?.pose;
    if (manifest.rigConfig?.features?.softMuscle === false) {
      const maxSoft = Math.max(
        ...torsoPose.softJiggle.map(Math.abs),
        ...torsoPose.softJiggleAux.map(Math.abs),
        ...torsoPose.pelvisSoft.map(Math.abs)
      );
      assert(maxSoft === 0, `[Suite 8:${entry.id}] softMuscle=false character leaked softJiggle=${maxSoft}`);
    }
    if (wingLPose) {
      assert(wingLPose.deformParams[2] < -0.1, `[Suite 8:${entry.id}] Wing did not spread on done: fold=${wingLPose.deformParams[2]}`);
    }
    // Verify LTPO-style motion envelope: `done` stays high-motion without mouse input; `idle` + far mouse stays calm
    for (let i = 0; i < 120; i++) rig.update(1 / 60, 1 / 60);
    assert(
      rig.isHighMotion(),
      `[Suite 8:${entry.id}] done should remain high-motion for 120 Auto (env=${rig._motionEnv.toFixed(1)})`
    );
    const idleRig = new MechaSharkRig(createMockEngine(manifest), manifest, { seed: 777 });
    for (let i = 0; i < 150; i++) idleRig.update(1 / 60, 1 / 60);
    for (let i = 0; i < 60; i++) {
      idleRig.setGlobalPointer(1.8 * Math.sin(i * 0.08), 0.4 * Math.cos(i * 0.08), 1100);
      idleRig.update(1 / 60, 1 / 60);
    }
    assert(
      !idleRig.isHighMotion(),
      `[Suite 8:${entry.id}] idle + far mouse should not trigger 120 Auto (env=${idleRig._motionEnv.toFixed(1)})`
    );

    // Verify sleeping -> drowsy manual transition sticks (idleElapsed resets out of >=600s sleep band)
    // and characters with eyelid dead-zones keep drowsy eyelids clearly lower than idle across a full cycle.
    const restRig = new MechaSharkRig(createMockEngine(manifest), manifest, { seed: 777 });
    restRig.blinkTimer = 999;
    for (let i = 0; i < 60; i++) restRig.update(1 / 60, 1 / 60);
    const idleLid = restRig.blinkValue;
    restRig.setState("sleeping");
    for (let i = 0; i < 60; i++) restRig.update(1 / 60, 1 / 60);
    assert(restRig.stateName === "sleeping", `[Suite 8:${entry.id}] Expected sleeping state`);
    restRig.setState("drowsy");
    let minDrowsyLid = Infinity;
    for (let i = 0; i < 480; i++) {
      restRig.blinkTimer = 999;
      restRig.update(1 / 60, 1 / 60);
      if (i >= 90 && restRig.blinkValue < minDrowsyLid) {
        minDrowsyLid = restRig.blinkValue;
      }
    }
    assert(
      restRig.stateName === "drowsy",
      `[Suite 8:${entry.id}] sleeping -> drowsy reverted to ${restRig.stateName} (idleElapsed=${restRig.idleElapsed})`
    );
    assert(
      minDrowsyLid >= idleLid + 0.20,
      `[Suite 8:${entry.id}] drowsy eyelid lifted too close to idle: minDrowsy=${minDrowsyLid.toFixed(3)} vs idle=${idleLid.toFixed(3)}`
    );

    // Verify character-calibrated upper chest & chest/abs split physics (when softMuscle is enabled)
    if (manifest.rigConfig?.features?.softMuscle !== false && Array.isArray(manifest.rigConfig?.torsoSoftZones)) {
      const baseEng = createMockEngine(manifest);
      const baseRig = new MechaSharkRig(baseEng, manifest, { seed: 888 });
      const pokeEng = createMockEngine(manifest);
      const pokeRig = new MechaSharkRig(pokeEng, manifest, { seed: 888 });
      const upperChestHit = makeHit(manifest, "torso_base", "chest", "muscle", 0.64, 0.14);
      pokeRig.handlePoke(upperChestHit, 0, 18);
      for (let i = 0; i < 4; i++) {
        baseRig.update(1 / 60, 1 / 60);
        pokeRig.update(1 / 60, 1 / 60);
      }
      const torsoMesh = meshes.find((m) => m.def.id === "torso_base");
      const bp = baseEng.layerMap.get("torso_base").pose;
      const pp = pokeEng.layerMap.get("torso_base").pose;
      const [bx, by] = applyLocalDeform(
        1, upperChestHit.x, upperChestHit.y, 0.64, 0.14, 1.0,
        torsoMesh.pivotPx, canvasSize, bp.deformParams, bp.softJiggle, bp.softJiggleAux, bp.pelvisSoft, bp.softImpulse,
        torsoMesh.tailCfg, torsoMesh.torsoZones
      );
      const [px, py] = applyLocalDeform(
        1, upperChestHit.x, upperChestHit.y, 0.64, 0.14, 1.0,
        torsoMesh.pivotPx, canvasSize, pp.deformParams, pp.softJiggle, pp.softJiggleAux, pp.pelvisSoft, pp.softImpulse,
        torsoMesh.tailCfg, torsoMesh.torsoZones
      );
      const upperDelta = Math.hypot(px - bx, py - by);
      assert(
        upperDelta > 0.8 && upperDelta < 12.0,
        `[Suite 8:${entry.id}] Upper chest poke deflection out of expected subtle range: ${upperDelta.toFixed(3)}px`
      );
      const qPoke = evalMeshQuality(torsoMesh, canvasSize, pp, null);
      assert(qPoke.inverted === 0 && qPoke.minRatio >= MIN_AREA_RATIO, `[Suite 8:${entry.id}] Upper chest poke inverted mesh`);
    }

    // Verify brow_ridge (mode 9) analytical extremes + eyelid/smile coupling when present
    const browMeshes = meshes.filter((m) => m.mode === 9);
    if (browMeshes.length > 0) {
      for (const bm of browMeshes) {
        const outerDrop =
          bm.def.id === "brow_r"
            ? Number(manifest.rigConfig?.motionScale?.browROuterDropPx) || 0.0
            : Number(manifest.rigConfig?.motionScale?.browLOuterDropPx) || 0.0;
        const sideW = (bm.def.id === "brow_r" ? -1.0 : 1.0) * (1.0 + outerDrop);
        for (const mood of [-1.4, 0.0, 1.5]) {
          for (const lidPress of [0.0, 1.0]) {
            for (const smileArch of [0.0, 1.0]) {
              const q = evalMeshQuality(bm, canvasSize, { deformParams: [mood, lidPress, smileArch, sideW] }, null);
              assert(
                q.inverted === 0 && q.minRatio >= MIN_AREA_RATIO,
                `[Suite 8:${entry.id}] brow_ridge ${bm.def.id} collapsed at mood=${mood} lid=${lidPress} smile=${smileArch}: inv=${q.inverted} ratio=${q.minRatio.toFixed(3)}`
              );
            }
          }
        }
        // Verify eye-rim orbital base (fy >= 0.60) stays strictly pinned (0px upward lift) during upward raise + smile
        const sideSign = bm.def.id === "brow_r" ? -1.0 : 1.0;
        const [, liftedBotY] = applyLocalDeform(
          9, 920, 240, 0.5, 0.62, 0.0, bm.pivotPx, canvasSize,
          [-1.0, 0.0, 1.0, sideSign], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0], [0, 0, 0.5, 0.5]
        );
        assert(
          Math.abs(liftedBotY - 240) < 1e-4,
          `[Suite 8:${entry.id}] brow_ridge bottom rim lifted during raise+smile: dy=${(liftedBotY - 240).toFixed(3)}`
        );
      }
      const brEng = createMockEngine(manifest);
      const brRig = new MechaSharkRig(brEng, manifest, { seed: 777 });
      brRig.blinkTimer = 999;
      for (let i = 0; i < 60; i++) brRig.update(1 / 60, 1 / 60);
      const idleLidPress = brEng.layerMap.get("brow_l").pose.deformParams[1];
      assert(idleLidPress <= 0.05, `[Suite 8:${entry.id}] brow_ridge lidPress should stay ~0 in open idle, got ${idleLidPress.toFixed(3)}`);
      brRig.setState("sleeping");
      for (let i = 0; i < 90; i++) brRig.update(1 / 60, 1 / 60);
      const sleepLidPress = brEng.layerMap.get("brow_l").pose.deformParams[1];
      assert(sleepLidPress >= 0.45, `[Suite 8:${entry.id}] brow_ridge lidPress should engage during sleeping, got ${sleepLidPress.toFixed(3)}`);
      brRig.overrides.blink = 1.0;
      brRig.update(1 / 60, 1 / 60);
      const fullBlinkLidPress = brEng.layerMap.get("brow_l").pose.deformParams[1];
      assert(fullBlinkLidPress >= 0.95, `[Suite 8:${entry.id}] brow_ridge lidPress should reach ~1.0 on full blink, got ${fullBlinkLidPress.toFixed(3)}`);
      brRig.overrides.blink = null;
      brRig.setState("done");
      for (let i = 0; i < 90; i++) brRig.update(1 / 60, 1 / 60);
      const doneSmileArch = brEng.layerMap.get("brow_l").pose.deformParams[2];
      assert(doneSmileArch >= 0.45, `[Suite 8:${entry.id}] brow_ridge smileArch should engage on done, got ${doneSmileArch.toFixed(3)}`);
    }
    reports.push({ id: entry.id, layers: manifest.layers.length, ...mat });
  }
  return reports;
}

function runSuite9PhysicalDestruction(manifest) {
  const cw = manifest.canvas.width;
  const ch = manifest.canvas.height;

  function createDestructionHarness() {
    const eng = createMockEngine(manifest);
    const activePoses = new Map();
    const cueLog = [];
    let oilRuptures = 0;
    let coreShutdownBursts = 0;
    let doneSparkles = 0;
    let fuelLeaks = 0;
    let hydraulicLeaks = 0;
    let firePlumes = 0;
    let shortSparks = 0;
    let severanceBursts = 0;
    let explosions = 0;
    let repairShimmers = 0;

    eng.hasLayerPose = (layerId, poseName) => {
      if (poseName === "normal") return true;
      const def = eng.layerMap.get(layerId)?.def;
      return Boolean(def?.poses && def.poses[poseName]);
    };
    eng.setLayerPose = (layerId, poseName = "normal") => {
      const layer = eng.layerMap.get(layerId);
      if (!layer) return false;
      const target = poseName !== "normal" && eng.hasLayerPose(layerId, poseName) ? poseName : "normal";
      activePoses.set(layerId, target);
      layer.activePose = target;
      return true;
    };
    eng.transformLayerPoint = (_layerId, lx, ly) => ({ x: lx, y: ly });
    eng._getInvWorldMat = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
    eng.vfx.spawnWeaponCue = (x, y, opts) => cueLog.push({ x, y, ...opts });
    eng.vfx.spawnDamageImpact = () => {};
    eng.vfx.spawnBreachLeak = (_x, _y, kind) => {
      if (kind === "oil") hydraulicLeaks++;
    };
    eng.vfx.spawnFuelLeak = () => { fuelLeaks++; };
    eng.vfx.spawnFirePlume = () => { firePlumes++; };
    eng.vfx.spawnPartShortCircuit = () => { shortSparks++; };
    eng.vfx.spawnOilRupture = () => { oilRuptures++; };
    eng.vfx.spawnCoreShutdownBurst = () => { coreShutdownBursts++; };
    eng.vfx.burstDoneSparkles = () => { doneSparkles++; };
    eng.vfx.spawnSeveranceBurst = () => { severanceBursts++; };
    eng.vfx.spawnExplosion = () => { explosions++; };
    eng.vfx.burstRepairShimmer = () => { repairShimmers++; };

    const rig = new MechaSharkRig(eng, manifest, { seed: 909 });
    const dmg = new DestructionController(eng, {});
    eng.destruction = dmg;
    rig.setDestructionController(dmg);
    dmg.setEnabled(true);
    return {
      eng,
      rig,
      dmg,
      activePoses,
      cueLog,
      getOilRuptures: () => oilRuptures,
      getCoreShutdownBursts: () => coreShutdownBursts,
      getDoneSparkles: () => doneSparkles,
      getFuelLeaks: () => fuelLeaks,
      getHydraulicLeaks: () => hydraulicLeaks,
      getFirePlumes: () => firePlumes,
      getShortSparks: () => shortSparks,
      getSeveranceBursts: () => severanceBursts,
      getExplosions: () => explosions,
      getRepairShimmers: () => repairShimmers,
    };
  }

  // 1) Calm outside body, snappy guard raise on body hover, prompt lower on exit & ZERO fake guard intercept
  {
    const { eng, rig, dmg, cueLog } = createDestructionHarness();
    // Hovering in transparent margin beside Mecha-Shark or a very brief 0.05s flick MUST stay calm
    dmg.updateThreatPointer(cw * 0.12, 760, true);
    for (let i = 0; i < 20; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "normal" && dmg.threat.armRGuardPose === "normal", "[Suite 9] Cursor in outer margin must NOT trigger frantic guard");
    dmg.updateThreatPointer(cw * 0.5, 280, true);
    for (let i = 0; i < 3; i++) rig.update(1 / 60, 1 / 60); // 0.05s < 0.09s calm aim-dwell
    assert(dmg.threat.armLGuardPose === "normal", "[Suite 9] Very brief 0.05s flick over head must stay calm before aim-dwell");

    // Deliberate aim over head raises guard snappily (~0.25s)
    for (let i = 0; i < 16; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "guard_high", `[Suite 9] Expected snappy guard_high over head, got ${dmg.threat.armLGuardPose}`);
    assert(dmg.threat.armRGuardPose === "guard_high", `[Suite 9] Expected snappy R guard_high over head, got ${dmg.threat.armRGuardPose}`);

    // Moving mouse back outside body lowers guard promptly (~0.35s)
    dmg.updateThreatPointer(cw * 0.08, 280, true);
    for (let i = 0; i < 24; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "normal" && dmg.threat.armLGuardAmt < 0.35, `[Suite 9] Guard must lower promptly after cursor leaves body (pose=${dmg.threat.armLGuardPose}, amt=${dmg.threat.armLGuardAmt.toFixed(2)})`);

    // Re-raise guard_high over head for subsequent belly unguarded check
    dmg.updateThreatPointer(cw * 0.5, 280, true);
    for (let i = 0; i < 24; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "guard_high", `[Suite 9] Expected guard_high re-raised over head, got ${dmg.threat.armLGuardPose}`);

    // Strike exposed torso_base belly while arms are up at head -> MUST NOT fake-redirect onto arms!
    const torsoHit = { layerId: "torso_base", zone: "abs", x: 876, y: 1180, fracX: 0.5, fracY: 0.70 };
    const res = dmg.applyImpact(torsoHit, rig, { tool: "hammer" });
    assert(res && !res.guarded && res.layerId === "torso_base", `[Suite 9] Fake guard intercept detected on torso_base: ${JSON.stringify(res)}`);
    assert(dmg.zones.arm_left === 1.0 && dmg.zones.arm_right === 1.0, "[Suite 9] Arms took fake redirected damage when belly was hit");
    assert(dmg.zones.abs < 1.0, "[Suite 9] Belly failed to take unguarded hit");
    assert(cueLog.some((c) => c.tool === "hammer"), "[Suite 9] Missing hammer weapon visual cue");

    // Move threat to center chest -> arms track cleanly via shoulder-locked rigid rotation + minimal (<=12px) protraction (0px shoulder socket detachment!)
    dmg.updateThreatPointer(876, 760, true);
    for (let i = 0; i < 65; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "guard_middle", `[Suite 9] Expected guard_middle on chest, got ${dmg.threat.armLGuardPose}`);
    assert(
      dmg.threat.armLRot > 0.04 && dmg.threat.armLRot <= 0.11 && dmg.threat.armLTx < 0 && Math.abs(dmg.threat.armLTx) <= 22 && Math.abs(dmg.threat.armLTy) <= 14,
      `[Suite 9] Shoulder-locked rigid guard bounds violated on guard_middle (shoulder detachment risk): rot=${dmg.threat.armLRot.toFixed(3)}, tx=${dmg.threat.armLTx.toFixed(1)}, ty=${dmg.threat.armLTy.toFixed(1)}`
    );
    // Also verify guard_low keeps shoulder strictly locked (no 72px inward drift or vertical shrug notch!)
    dmg.updateThreatPointer(876, 1180, true);
    for (let i = 0; i < 65; i++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "guard_low", `[Suite 9] Expected guard_low on abs, got ${dmg.threat.armLGuardPose}`);
    assert(
      Math.abs(dmg.threat.armLRot) <= 0.11 && Math.abs(dmg.threat.armLTx) <= 22 && Math.abs(dmg.threat.armLTy) <= 14,
      `[Suite 9] Shoulder-locked rigid guard bounds violated on guard_low (shoulder detachment risk): rot=${dmg.threat.armLRot.toFixed(3)}, tx=${dmg.threat.armLTx.toFixed(1)}, ty=${dmg.threat.armLTy.toFixed(1)}`
    );
    // Restore chest threat for subsequent arm-block durability test
    dmg.updateThreatPointer(876, 760, true);
    for (let i = 0; i < 65; i++) rig.update(1 / 60, 1 / 60);
    const armLPose = eng.layerMap.get("arm_left").pose;
    assert(armLPose.deformParams[1] === 0 && armLPose.deformParams[2] === 0 && armLPose.deformParams[3] === 0, "[Suite 9] Guard arm must have zero rubber warping deform");

    // Direct physical hits on raised guarding arm -> genuine block AND tough gauntlet durability!
    const armHit = { layerId: "arm_left", zone: "arm_left", x: 1080, y: 810, fracX: 0.3, fracY: 0.5 };
    const blockRes = dmg.applyImpact(armHit, rig, { tool: "hammer" });
    assert(blockRes && blockRes.guarded && blockRes.layerId === "arm_left", "[Suite 9] Physical hit on raised guard arm should register guarded=true");
    assert(dmg.zones.arm_left < 1.0 && dmg.zones.chest === 1.0, "[Suite 9] Physical guard hit must damage only arm_left, not chest");
    // 4 more blocked hammer hits across intact/early-damaged arm must NOT prematurely disable the arm!
    for (let h = 0; h < 4; h++) {
      dmg.applyImpact({ layerId: "arm_left", zone: "arm_left", x: 1080 + h * 18, y: 810 + h * 12, fracX: 0.35, fracY: 0.5 }, rig, { tool: "hammer" });
    }
    assert(!dmg.faults.armLDisabled, `[Suite 9] Guard arm disabled way too fast after 5 hammer hits (zone=${dmg.zones.arm_left.toFixed(2)}, act=${dmg.components.arm_l_actuator.hp.toFixed(2)})`);
  }

  // 2) Individual L/R eye destruction -> pitch-black dead optics + blindness stops preemptive guard + delayed post-hit guard
  {
    const { eng, rig, dmg } = createDestructionHarness();
    // Railgun direct hits to left eye -> 1st damages, 2nd destroys ONLY left eye
    const eyeLHit = { layerId: "eye_iris_l", zone: "head", x: 958, y: 262, fracX: 0.5, fracY: 0.5 };
    const resL1 = dmg.applyImpact(eyeLHit, rig, { tool: "railgun" });
    const resL2 = dmg.applyImpact(eyeLHit, rig, { tool: "railgun" });
    assert(resL1?.newlyBrokenOptic === "left" || resL2?.newlyBrokenOptic === "left", `[Suite 9] Railgun eye_iris_l should break left optic within 2 shots`);
    assert(dmg.faults.opticLBroken && !dmg.faults.opticRBroken && !dmg.faults.blind, "[Suite 9] Expected only left eye broken");

    for (let i = 0; i < 6; i++) rig.update(1 / 60, 1 / 60);
    const irisL = eng.layerMap.get("eye_iris_l").pose;
    const irisR = eng.layerMap.get("eye_iris_r").pose;
    assert(irisL.intensity <= 0.08 && irisL.bloom === 0, `[Suite 9] Broken left eye must turn pitch black (int=${irisL.intensity}, bloom=${irisL.bloom})`);
    assert(irisR.intensity > 0.5 && irisR.bloom > 0.1, `[Suite 9] Intact right eye must remain glowing (int=${irisR.intensity})`);

    // Drag laser across right eye -> tests unified laser-drag optic destruction & full blindness!
    dmg.setTool("laser");
    for (let step = 0; step < 8; step++) {
      const eyeRHit = { layerId: "eye_iris_r", zone: "head", x: 765 + step * 18, y: 262, fracX: 0.5, fracY: 0.5 };
      dmg.applyDragTool(eyeRHit, rig);
    }
    dmg.endDragTool();
    assert(dmg.faults.opticRBroken && dmg.faults.blind, "[Suite 9] Laser drag across right eye must trigger full blindness");

    // Let the post-blinding face-flinch guard hold (~2.65s) expire cleanly, then verify hovering NEVER triggers preemptive guard!
    for (let i = 0; i < 210; i++) rig.update(1 / 60, 1 / 60);
    dmg.updateThreatPointer(876, 280, true);
    rig.setPointerNormalized(0.9, -0.2);
    for (let i = 0; i < 60; i++) rig.update(1 / 60, 1 / 60);
    assert(!dmg.threat.visionActive, "[Suite 9] Blind companion must have visionActive=false");
    assert(
      dmg.threat.armLGuardPose === "normal" && dmg.threat.armRGuardPose === "normal" && dmg.threat.armLGuardAmt < 0.01,
      `[Suite 9] Blind companion raised preemptive guard on hover! poseL=${dmg.threat.armLGuardPose}, amtL=${dmg.threat.armLGuardAmt}`
    );
    assert(irisR.intensity <= 0.08 && irisR.bloom === 0, "[Suite 9] Destroyed right eye must also be pitch black");

    // Strike belly while blind -> 1-beat latency BEFORE belatedly guarding the struck belly spot!
    const blindBellyHit = { layerId: "torso_base", zone: "abs", x: 876, y: 1180, fracX: 0.5, fracY: 0.70 };
    dmg.applyImpact(blindBellyHit, rig, { tool: "hammer" });
    rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.blindReactionPending && dmg.threat.armLGuardPose === "normal",
      "[Suite 9] Blind guard must wait reaction latency before raising arms"
    );

    // Move cursor silently up to head WITHOUT clicking -> blind guard must wait 0.36s latency then cover struck BELLY!
    dmg.updateThreatPointer(876, 260, true);
    for (let i = 0; i < 16; i++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.blindReactionPending && dmg.threat.armLGuardPose === "normal",
      `[Suite 9] Blind delayed guard fired too early at ~0.27s (expected ~0.36s latency)`
    );
    for (let i = 0; i < 80; i++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.blindGuardActive && dmg.threat.armLGuardPose === "guard_low",
      `[Suite 9] Blind delayed guard should cover struck belly (guard_low), got active=${dmg.threat.blindGuardActive}, pose=${dmg.threat.armLGuardPose}`
    );
  }

  // 3) Localized internal anatomy durability (6 chest hammer hits must NOT kill power core; sustained hits rupture tank & offline core)
  {
    const { eng, rig, dmg, getOilRuptures, getCoreShutdownBursts, getDoneSparkles } = createDestructionHarness();
    const coreHit = { layerId: "torso_base", zone: "chest", x: 876, y: 710, fracX: 0.5, fracY: 0.34 };
    for (let i = 0; i < 6; i++) dmg.applyImpact(coreHit, rig, { tool: "hammer" });
    assert(
      !dmg.faults.coreOffline && dmg.components.power_core.hp > 0.45,
      `[Suite 9] Power core broke way too fast after 6 chest hammer hits (hp=${dmg.components.power_core.hp.toFixed(2)})`
    );

    const bellyHit = { layerId: "torso_base", zone: "abs", x: 876, y: 1150, fracX: 0.5, fracY: 0.68 };
    for (let i = 0; i < 6; i++) dmg.applyImpact(bellyHit, rig, { tool: "hammer" });
    assert(
      !dmg.components.fuel_tank.leaking && dmg.components.fuel_tank.hp > 0.56,
      `[Suite 9] Armored fuel tank must NOT leak after 6 belly hammer hits (hp=${dmg.components.fuel_tank.hp.toFixed(2)})`
    );
    for (let i = 0; i < 12; i++) dmg.applyImpact(bellyHit, rig, { tool: "railgun" });
    assert(
      dmg.components.fuel_tank.ruptured && getOilRuptures() >= 1 && dmg.components.fuel_tank.fuel <= 0.10,
      `[Suite 9] Sustained railgun hits on belly fuel tank should trigger full-tank oil blowout (fuel=${dmg.components.fuel_tank.fuel.toFixed(2)})`
    );

    for (let i = 0; i < 12; i++) dmg.applyImpact(coreHit, rig, { tool: "railgun" });
    assert(dmg.faults.coreOffline && dmg.faults.blind && dmg.faults.armLDisabled && dmg.faults.armRDisabled, "[Suite 9] Sustained core destruction must cause full shutdown");
    assert(getCoreShutdownBursts() >= 1 && dmg.faults.coreShutdownConvulseTimer > 0.4, "[Suite 9] Core shutdown must emit non-explosive EMP/steam burst and convulsion");
    // Let 0.65s shutdown convulsion complete, then verify changing agent states produces ZERO difference vs staying idle!
    for (let f = 0; f < 90; f++) rig.update(1 / 60, 1 / 60);
    assert(eng.layerMap.get("eye_iris_l").pose.intensity <= 0.08 && eng.layerMap.get("eye_iris_r").pose.intensity <= 0.08, "[Suite 9] Core shutdown must darken both eyes");
    const runOfflineStateCheck = (switchStates) => {
      const h = createDestructionHarness();
      const cHit = { layerId: "torso_base", zone: "chest", x: 876, y: 710, fracX: 0.5, fracY: 0.34 };
      for (let i = 0; i < 12; i++) h.dmg.applyImpact(cHit, h.rig, { tool: "railgun" });
      for (let f = 0; f < 60; f++) h.rig.update(1 / 60, 1 / 60);
      const spBefore = h.getDoneSparkles();
      if (switchStates) h.rig.setState("done", { forceEffects: true });
      for (let f = 0; f < 30; f++) h.rig.update(1 / 60, 1 / 60);
      if (switchStates) h.rig.setState("responding", { forceEffects: true });
      for (let f = 0; f < 30; f++) h.rig.update(1 / 60, 1 / 60);
      if (switchStates) h.rig.setState("error", { forceEffects: true });
      for (let f = 0; f < 30; f++) h.rig.update(1 / 60, 1 / 60);
      return { snap: snapshotRigPoses(h.rig), sparklesDelta: h.getDoneSparkles() - spBefore };
    };
    const offIdle = runOfflineStateCheck(false);
    const offSwitched = runOfflineStateCheck(true);
    assert(offSwitched.sparklesDelta === 0, "[Suite 9] coreOffline must suppress state-change sparkles/VFX");
    assert(
      JSON.stringify(offIdle.snap) === JSON.stringify(offSwitched.snap),
      "[Suite 9] coreOffline must be 100% invariant to agent state changes (done/responding/error vs idle)"
    );

    // Extensible custom weapon registration works with zero hardcoded branches
    registerDestructionTool({
      id: "qa_plasma_test",
      mode: "impact",
      damageType: "pierce",
      armorDamage: { normal: 1.05, guarded: 0.55 },
      sfxKey: "dmg_railgun",
      vfxStyle: "railgun",
      buildStamp: () => ({ breachRadiusPx: 30, crackRadiusPx: 40, crackRays: 4 }),
    });
    dmg.repairAll(false);
    dmg.setTool("qa_plasma_test");
    assert(dmg.tool === "qa_plasma_test", "[Suite 9] Custom registered weapon should be selectable via setTool()");
    const customRes = dmg.applyImpact(coreHit, rig);
    assert(customRes && customRes.didBreach, "[Suite 9] Custom registered weapon failed to apply damage");
  }

  // 4) Continuous shock stability (no 360° arm spin, no hitstop lag, no reaction NaN), brow damage, fuel leak boost, & per-part statuses
  {
    const { eng, rig, dmg, getFuelLeaks, getFirePlumes, getShortSparks } = createDestructionHarness();
    // Repeated shock bursts on arm_left MUST stay bounded, skip hitstop stutter, and ONLY short-circuit arm_left!
    dmg.setTool("shock");
    let maxArmRot = 0;
    for (let i = 0; i < 25; i++) {
      const hit = { layerId: "arm_left", zone: "arm_left", x: 1380 + (i % 3) * 42, y: 820 + (i % 2) * 35, fracX: 0.5, fracY: 0.5 };
      if (i % 2 === 0) dmg.applyImpact(hit, rig);
      else dmg.applyDragTool(hit, rig);
      assert(!dmg.getHitstopActive(), "[Suite 9] Shock tool must NOT trigger hitstop stutter");
      rig.update(1 / 60, 1 / 60);
      assert(Number.isFinite(rig.reaction.timer), "[Suite 9] rig.reaction.timer became NaN on shock impact");
      maxArmRot = Math.max(
        maxArmRot,
        Math.abs(eng.layerMap.get("arm_left").pose.rot),
        Math.abs(eng.layerMap.get("arm_right").pose.rot)
      );
    }
    assert(maxArmRot <= 0.34, `[Suite 9] Continuous shock spun arm out of anatomical bounds: maxRot=${maxArmRot.toFixed(3)} rad`);
    assert(dmg.status.hasEffect("arm_left", "short_circuit"), "[Suite 9] Shock on arm_left must apply per-part short_circuit to arm_left");
    const scInst = dmg.status.getEffect("arm_left", "short_circuit");
    assert(scInst && scInst.nextPulseTimer >= 4.5, `[Suite 9] Calmer randomized short_circuit interval expected >= 4.5s, got ${scInst?.nextPulseTimer}`);
    assert(!dmg.status.hasEffect("arm_right", "short_circuit"), "[Suite 9] Per-part short_circuit on arm_left must NOT leak to arm_right");
    assert(dmg.faults.partStatus.armLShorted && !dmg.faults.partStatus.armRShorted, "[Suite 9] Only arm_left should be shorted");
    assert(getShortSparks() >= 1, "[Suite 9] Per-part short_circuit must emit localized spark VFX");

    // Direct brow damage creates damage mask directly on brow_l & increments browLDamage
    const browHit = { layerId: "brow_l", zone: "head", x: 955, y: 218, fracX: 0.5, fracY: 0.5 };
    const browRes = dmg.applyImpact(browHit, rig, { tool: "hammer" });
    assert(browRes && browRes.layerId === "brow_l", `[Suite 9] Brow hit should target brow_l directly, got ${browRes?.layerId}`);
    assert(dmg._surfaces.has("brow_l") && dmg.faults.browLDamage > 0, "[Suite 9] brow_l failed to record damage mask or browLDamage");

    // Belly fuel leak spawns boosted spawnFuelLeak stream AND ignites localized fire on torso_base when hit by laser/shock!
    const bellyHit = { layerId: "torso_base", zone: "abs", x: 876, y: 1150, fracX: 0.5, fracY: 0.68 };
    for (let i = 0; i < 6; i++) dmg.applyImpact(bellyHit, rig, { tool: "railgun" });
    for (let f = 0; f < 30; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.components.fuel_tank.leaking && dmg.status.hasEffect("torso_base", "oil_leak"), "[Suite 9] Belly fuel tank should register per-part oil_leak");
    assert(getFuelLeaks() >= 4, `[Suite 9] Boosted belly fuel leak should emit vigorous spawnFuelLeak stream (got ${getFuelLeaks()})`);

    // Shock/laser spark on leaking fuel tank ignites per-part fire ONLY on torso_base initially (not instant whole-body)
    dmg.applyImpact(bellyHit, rig, { tool: "shock" });
    for (let f = 0; f < 20; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.status.hasEffect("torso_base", "fire"), "[Suite 9] Spark on leaking fuel tank must ignite per-part fire on torso_base");
    assert(!dmg.status.hasEffect("tail_back", "fire"), "[Suite 9] Fire must remain localized per part, not instant whole-body");
    assert(getFirePlumes() >= 2, `[Suite 9] Per-part fire must emit localized flame plumes (got ${getFirePlumes()})`);
  }

  // 5) Phase D4: Guard-pose internals, part severance + tumbling debris + repair, flamethrower + pat_fire, plug_leak, sticky_bomb + brush_off/detonation
  {
    // 5a) All 6 guard poses must declare internalFile in manifest.json
    for (const armId of ["arm_left", "arm_right"]) {
      const def = manifest.layers.find((l) => l.id === armId);
      for (const pn of ["guard_high", "guard_middle", "guard_low"]) {
        assert(
          def?.poses?.[pn]?.internalFile,
          `[Suite 9] Missing Phase D4 guard pose internalFile on ${armId}:${pn}`
        );
      }
    }

    // 5b) Part Severance: visual-damage-coupled durability + floor-landing/resting debris + Repair
    const { eng, rig, dmg, getSeveranceBursts } = createDestructionHarness();
    dmg.setAutoGuard(false);
    dmg.setTool("laser");
    // Early small scratches on one spot must NOT sever an intact-looking arm
    for (let step = 0; step < 10; step++) {
      dmg.applyDragTool({ layerId: "arm_left", zone: "arm_left", x: 1340 + (step % 2) * 16, y: 740, fracX: 0.4, fracY: 0.3 }, rig);
      rig.update(1 / 60, 1 / 60);
    }
    assert(!dmg.debris.isSevered("arm_left"), "[Suite 9] Intact-looking arm_left must NOT sever prematurely after light scratches");
    // Sustained broad cutting across arm_left builds visible hull destruction & severs cleanly
    for (let step = 0; step < 65 && !dmg.debris.isSevered("arm_left"); step++) {
      const col = step % 5;
      const row = Math.floor(step / 5) % 8;
      const cutHit = { layerId: "arm_left", zone: "arm_left", x: 1240 + col * 68, y: 540 + row * 115, fracX: 0.5, fracY: 0.5 };
      dmg.applyDragTool(cutHit, rig);
      rig.update(1 / 60, 1 / 60);
    }
    dmg.endDragTool();
    rig.update(1 / 60, 1 / 60);
    assert(dmg.debris.isSevered("arm_left") && dmg.faults.armLSevered && dmg.faults.armLDisabled, "[Suite 9] Sustained broad laser cutting must sever arm_left");
    assert(dmg.getLayerVisualDamage("arm_left") >= 0.16, `[Suite 9] Severed arm_left must have matching visible hull wear (>=0.16), got ${dmg.getLayerVisualDamage("arm_left").toFixed(3)}`);
    assert(dmg.getSeveredDebris().length >= 1, "[Suite 9] Severed arm_left must spawn tumbling 2D debris");
    assert(eng.layerMap.get("arm_left").pose.opacity === 0, "[Suite 9] Severed arm_left must hide attached rig layer (opacity=0)");
    assert(getSeveranceBursts() >= 1, "[Suite 9] Severance must emit socket spark/shard burst");
    assert(dmg._breachSites.some((b) => b.layerId === "torso_base" && b.kind === "socket"), "[Suite 9] Severed arm_left must expose sparking shoulder socket on torso_base");

    // Verify severed arm lands on window floor, rests visibly for ~4.8s, and then fades out cleanly
    for (let f = 0; f < 130; f++) rig.update(1 / 60, 1 / 60);
    const landedDebris = dmg.getSeveredDebris();
    assert(landedDebris.length >= 1 && landedDebris[0].settled && landedDebris[0].opacity > 0.9, "[Suite 9] Severed debris must land and rest on bottom window floor");
    for (let f = 0; f < 390; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.getSeveredDebris().length === 0, "[Suite 9] Settled floor debris must fade out cleanly after rest duration");

    // 1-click Repair restores severed limbs & clears debris cleanly
    dmg.repairAll(false);
    rig.update(1 / 60, 1 / 60);
    assert(!dmg.debris.hasAnySevered() && dmg.getSeveredDebris().length === 0, "[Suite 9] Repair must clear all severed parts and debris");
    assert(eng.layerMap.get("arm_left").pose.opacity === 1, "[Suite 9] Repair must restore severed arm_left opacity to 1");

    // 5c) Flamethrower ignites chest fire (zero hitstop) -> autonomous `pat_fire` self-aid extinguishes dry fire
    dmg.setAutoGuard(true);
    dmg.setTool("flamethrower");
    const chestHit = { layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.36 };
    for (let s = 0; s < 5; s++) {
      dmg.applyDragTool({ ...chestHit, x: 840 + s * 22 }, rig);
      assert(!dmg.getHitstopActive(), "[Suite 9] Flamethrower must NOT trigger hitstop stutter");
    }
    dmg.endDragTool();
    dmg.updateThreatPointer(0, 0, false);
    assert(dmg.status.hasEffect("torso_base", "fire"), "[Suite 9] Flamethrower sweep must ignite fire on torso_base");
    let sawPatFire = false;
    for (let f = 0; f < 220; f++) {
      rig.update(1 / 60, 1 / 60);
      if (dmg.selfAid.action === "pat_fire") sawPatFire = true;
    }
    assert(sawPatFire, "[Suite 9] Autonomous self-aid must activate pat_fire on burning torso_base");
    assert(!dmg.status.hasEffect("torso_base", "fire"), "[Suite 9] Autonomous pat_fire should extinguish dry chest fire");

    // 5d) Autonomous `plug_leak` self-aid clutches leaking belly fuel tank when idle (without igniting it)
    dmg.repairAll(false);
    const bellyHit = { layerId: "torso_base", zone: "abs", x: 876, y: 1150, fracX: 0.5, fracY: 0.68 };
    for (let i = 0; i < 10 && !dmg.components.fuel_tank.leaking; i++) {
      dmg.applyImpact(bellyHit, rig, { tool: "railgun" });
    }
    dmg.updateThreatPointer(0, 0, false);
    let sawPlugLeak = false;
    for (let f = 0; f < 70; f++) {
      rig.update(1 / 60, 1 / 60);
      if (dmg.selfAid.action === "plug_leak" && dmg.selfAid.plugActive) sawPlugLeak = true;
    }
    assert(sawPlugLeak, "[Suite 9] Autonomous self-aid must activate plug_leak over leaking belly fuel tank");
  }

  // 6) Phase D4: 2D Ballistic Sticky Bomb — `brush_off` removal vs detonation + fin severance
  {
    const { rig, dmg, getExplosions } = createDestructionHarness();
    dmg.setAutoGuard(true);
    dmg.setTool("sticky_bomb");
    const chestHit = { layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.36 };
    const launchRes = dmg.applyImpact(chestHit, rig);
    assert(launchRes && launchRes.launched && dmg.ordnance.hasActiveOrdnance(), "[Suite 9] Sticky bomb must launch as 2D ballistic projectile");
    let sawBrushOff = false;
    for (let f = 0; f < 130; f++) {
      rig.update(1 / 60, 1 / 60);
      if (dmg.selfAid.action === "brush_off") sawBrushOff = true;
    }
    assert(sawBrushOff, "[Suite 9] Intact arm must initiate brush_off self-aid against attached sticky bomb");
    assert(getExplosions() === 0 && dmg.ordnance.getStuckCount() === 0, "[Suite 9] Successful brush_off must peel sticky bomb away before detonation");

    // With Auto Guard OFF (uninterrupted fuse): sticky bomb sticks to dorsal_fin, detonates & severs dorsal_fin
    // while keeping its cutout erosion bounded so the severed fin stays visibly intact while tumbling!
    dmg.repairAll(false);
    dmg.setAutoGuard(false);
    const finDef = manifest.layers.find((l) => l.id === "dorsal_fin");
    assert(finDef && finDef.breachCutout === true, "[Suite 9] dorsal_fin must use transparent plate cutout (breachCutout: true)");
    const finHit = { layerId: "dorsal_fin", zone: "dorsal_fin", x: 876, y: 120, fracX: 0.5, fracY: 0.45 };
    dmg.applyImpact(finHit, rig, { tool: "sticky_bomb", fuseSec: 0.85 });
    for (let f = 0; f < 90; f++) rig.update(1 / 60, 1 / 60);
    assert(getExplosions() >= 1, "[Suite 9] Unpeeled sticky bomb must detonate after fuse expires");
    assert(dmg.debris.isSevered("dorsal_fin"), "[Suite 9] Direct sticky bomb detonation on dorsal_fin must sever dorsal_fin");
    const finSurfAfterBlast = dmg._surfaces.get("dorsal_fin");
    assert(
      finSurfAfterBlast && finSurfAfterBlast.breachPx <= 140,
      `[Suite 9] dorsal_fin blast cutout must stay bounded so severed debris remains visible (got breachPx=${finSurfAfterBlast?.breachPx})`
    );
  }

  // 7) Hand tool mode, state-based guard delay (`drowsy` slow guard, `sleeping` zero hover + wake on hit) & Mecha-Shark scope gate
  {
    const { eng, rig, dmg } = createDestructionHarness();
    // Hand tool clears threat, ignores hover guard, and skips weapon damage
    dmg.setTool("hand");
    assert(dmg.isHandTool(), "[Suite 9] setTool('hand') must activate hand interaction mode");
    dmg.updateThreatPointer(876, 280, true);
    for (let f = 0; f < 30; f++) rig.update(1 / 60, 1 / 60);
    assert(
      !dmg.threat.visionActive && dmg.threat.armLGuardPose === "normal" && dmg.threat.armLGuardAmt < 0.01,
      "[Suite 9] Hand tool must never trigger preemptive guard on hover"
    );
    const handHit = dmg.applyImpact({ layerId: "torso_base", zone: "chest", x: 876, y: 760, fracX: 0.5, fracY: 0.35 }, rig);
    assert(handHit === null && dmg.faults.totalHits === 0, "[Suite 9] Hand tool must not apply weapon damage");

    // Drowsy state: strongly delayed hesitation (~0.52s) & slow arm raise vs awake idle
    dmg.setTool("hammer");
    rig.setState("drowsy");
    dmg.updateThreatPointer(876, 760, true);
    for (let f = 0; f < 24; f++) rig.update(1 / 60, 1 / 60); // 0.40s < 0.52s drowsy hesitation
    assert(
      dmg.threat.armLGuardPose === "normal" && dmg.threat.armLGuardAmt < 0.05,
      `[Suite 9] Drowsy guard must hesitate before raising arms (pose=${dmg.threat.armLGuardPose}, amt=${dmg.threat.armLGuardAmt.toFixed(2)})`
    );
    for (let f = 0; f < 85; f++) rig.update(1 / 60, 1 / 60); // ~1.8s total -> sluggishly raises guard after dwell + drowsy hesitation
    assert(
      dmg.threat.armLGuardPose === "guard_middle",
      `[Suite 9] Drowsy guard should eventually raise guard_middle slowly, got ${dmg.threat.armLGuardPose}`
    );

    // Sleeping state: ZERO hover reaction (first hit lands completely unguarded), direct hit wakes startled into idle!
    dmg.repairAll(false);
    rig.setState("sleeping");
    dmg.updateThreatPointer(876, 760, true);
    for (let f = 0; f < 90; f++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.armLGuardPose === "normal" && dmg.threat.armLGuardAmt < 0.01,
      `[Suite 9] Sleeping companion must not react to hovering threat (pose=${dmg.threat.armLGuardPose})`
    );
    const wakeHit = dmg.applyImpact({ layerId: "torso_base", zone: "chest", x: 876, y: 760, fracX: 0.5, fracY: 0.35 }, rig, { tool: "hammer" });
    assert(wakeHit && !wakeHit.guarded, "[Suite 9] First strike on sleeping companion must land unguarded");
    assert(rig.stateName === "idle", `[Suite 9] Direct hit on sleeping companion must startle awake into idle, got ${rig.stateName}`);
    dmg.updateThreatPointer(876, 760, true);
    for (let f = 0; f < 35; f++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.armLGuardPose === "guard_middle",
      `[Suite 9] After waking from sleep on hit, companion should guard normally (got ${dmg.threat.armLGuardPose})`
    );

    // Mecha-Shark scope guard: character manifest without rigConfig.destruction must reject setEnabled(true)
    const savedDestr = eng.manifest.rigConfig.destruction;
    delete eng.manifest.rigConfig.destruction;
    dmg.onCharacterLoaded();
    dmg.setEnabled(true);
    assert(!dmg.isSupported() && !dmg.enabled, "[Suite 9] Characters without rigConfig.destruction (e.g. Quasar) must keep Destruction Mode disabled");
    eng.manifest.rigConfig.destruction = savedDestr;
  }

  // 8) Asset-Dependent Destruction Upgrades: 10 clean per-part internals, L/R leg severance + balance/floor slump, 3-segment FK dangling wires/hoses
  {
    const baseInternalIds = manifest.layers.filter((l) => l.internalFile).map((l) => l.id);
    for (const reqId of ["torso_base", "head_base", "jaw_lower", "neck_collar", "arm_left", "arm_right", "pelvis_base", "leg_left", "leg_right", "tail_back"]) {
      assert(baseInternalIds.includes(reqId), `[Suite 9] Missing clean per-part internalFile on ${reqId}`);
    }
    const dAssets = manifest.rigConfig?.destruction?.danglingAssets || {};
    for (const aid of ["wires_1", "wires_2", "hose_1", "hose_2", "strand_1"]) {
      assert(dAssets[aid]?.file, `[Suite 9] Missing danglingAssets.${aid} in manifest`);
    }

    const { eng, rig, dmg } = createDestructionHarness();
    dmg.setAutoGuard(false);

    // 8a) Sever leg_right independently (broad visual wear + structural cut) -> hides leg_right, keeps leg_left intact, tilts pelvis gently, spawns dangling hose/wires
    dmg.setTool("laser");
    for (let step = 0; step < 75 && !dmg.debris.isSevered("leg_right"); step++) {
      const col = step % 5;
      const row = Math.floor(step / 5) % 8;
      dmg.applyDragTool({ layerId: "leg_right", zone: "legs", x: 370 + col * 85, y: 1280 + row * 115, fracX: 0.5, fracY: 0.35 }, rig);
      rig.update(1 / 60, 1 / 60);
    }
    dmg.endDragTool();
    for (let f = 0; f < 45; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.debris.isSevered("leg_right") && dmg.faults.legRSevered && !dmg.faults.legLSevered, "[Suite 9] Independent leg_right severance failed");
    assert(eng.layerMap.get("leg_right").pose.opacity === 0 && eng.layerMap.get("leg_left").pose.opacity === 1, "[Suite 9] Severed leg_right must hide while leg_left stays visible");
    const pelvisOneLeg = eng.layerMap.get("pelvis_base").pose;
    assert(pelvisOneLeg.rot < -0.04 && pelvisOneLeg.ty > 15 && pelvisOneLeg.ty < 90, `[Suite 9] 1-leg severance should gently tilt & dip pelvis (rot=${pelvisOneLeg.rot.toFixed(3)}, ty=${pelvisOneLeg.ty.toFixed(1)})`);
    const legCables = dmg.getDanglingCables().filter((c) => c.partId === "leg_right");
    assert(legCables.length === 3, `[Suite 9] Severed leg_right must spawn 3 dangling hose/wire bundles, got ${legCables.length}`);
    for (const c of legCables) {
      assert(Number.isFinite(c.a0) && Number.isFinite(c.a1) && Number.isFinite(c.a2) && Math.abs(c.a0) <= 0.80, "[Suite 9] Dangling cable FK angles must stay finite and bounded");
    }

    // 8b) Sever leg_left too -> gravity floor slump drop (~545px) + upward floor-contact tail curl so tail never clips out of window
    for (let step = 0; step < 75 && !dmg.debris.isSevered("leg_left"); step++) {
      const col = step % 5;
      const row = Math.floor(step / 5) % 8;
      dmg.applyDragTool({ layerId: "leg_left", zone: "legs", x: 960 + col * 85, y: 1280 + row * 115, fracX: 0.5, fracY: 0.35 }, rig);
      rig.update(1 / 60, 1 / 60);
    }
    dmg.endDragTool();
    for (let f = 0; f < 90; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.debris.isSevered("leg_left") && dmg.faults.legLSevered, "[Suite 9] Second leg (leg_left) severance failed");
    assert(eng.layerMap.get("leg_left").pose.opacity === 0, "[Suite 9] Both severed legs must have opacity=0");
    const pelvisTwoLegs = eng.layerMap.get("pelvis_base").pose;
    assert(pelvisTwoLegs.ty > 490, `[Suite 9] 2-leg severance must slump pelvis to floor height (>490px), got ty=${pelvisTwoLegs.ty.toFixed(1)}`);
    const tailSlumped = eng.layerMap.get("tail_back").pose;
    assert(tailSlumped.rot < -0.35 && tailSlumped.ty < -30, `[Suite 9] 2-leg slump must curl tail_back upward inside window bounds (rot=${tailSlumped.rot.toFixed(3)}, ty=${tailSlumped.ty.toFixed(1)})`);

    // 8b-2) Leg-aware retreat/peek/restore motion & landing dust VFX (2 legs vs 1 leg vs 0 legs)
    {
      const proto = WebGL2RigEngine.prototype;
      const stubEng = {
        canvas: { width: 520, height: 680 },
        canvasWidth: manifest.canvas.width,
        canvasHeight: manifest.canvas.height,
        camera: { centerX: 0.5, centerY: 0.505, zoom: 1.0 },
        viewBottomInset: 0.0,
        legExtendPx: 0.0,
        layerMap: eng.layerMap,
        destruction: dmg,
        retreatOffsetX: 0.0,
        retreatOffsetY: 0.0,
        retreatRot: 0.0,
        retreatPeekAmount: 0.35,
        jumpKinematics: { active: false, phase: "none", u: 0, inward: -1, lean: 0, airLift: 0, crouchAmt: 0, lookAhead: 0 },
        _retreatAnim: { active: false, mode: "visible", edge: "right", elapsed: 0, duration: 0.24, fromX: 0, fromY: 0, fromRot: 0, toX: 0, toY: 0, toRot: 0, isHopOut: false, isHideHop: false, hopPeakY: 0, anticDur: 0, flightDur: 0.3, settleDur: 0.22, launchY: 0, landY: 0, skidPeakX: 0, landFired: false, settleFired: false },
        onRetreatHopLand: null,
        onRetreatSettled: null,
        _getViewHalfExtents: proto._getViewHalfExtents,
        _getIntactLegStatus: proto._getIntactLegStatus,
        _computeFootSoles: proto._computeFootSoles,
        getLandingFootContact: proto.getLandingFootContact,
        _computeRetreatTargetNdc: proto._computeRetreatTargetNdc,
        setRetreatPose: proto.setRetreatPose,
        _resetJumpKinematics: proto._resetJumpKinematics,
        _stepRetreatAnim: proto._stepRetreatAnim,
      };
      const spawnedDustX = [];
      const mockVfx = {
        canvasWidth: manifest.canvas.width,
        theme: "default",
        _allocSlot(sx) { spawnedDustX.push(sx); },
      };

      // Both legs currently severed -> strictly horizontal hide/peek/restore, zero hop, zero landing dust
      assert(stubEng.getLandingFootContact() === null, "[Suite 9] 0-leg getLandingFootContact must return null");
      let landCallsLegless = 0;
      stubEng.onRetreatHopLand = () => { landCallsLegless++; };
      stubEng.setRetreatPose("hide", "right", { immediate: false });
      assert(!stubEng._retreatAnim.isHideHop, "[Suite 9] 0-leg VISIBLE->HIDE must not hop");
      for (let f = 0; f < 30; f++) {
        stubEng._stepRetreatAnim(1 / 60);
        assert(Math.abs(stubEng.retreatOffsetY) < 1e-6 && Math.abs(stubEng.retreatRot) < 1e-6, "[Suite 9] 0-leg HIDE must move strictly horizontally");
      }
      stubEng.setRetreatPose("visible", "right", { immediate: false, hop: true });
      assert(!stubEng._retreatAnim.isHopOut, "[Suite 9] 0-leg HIDE->VISIBLE must not leap-in");
      for (let f = 0; f < 35; f++) {
        stubEng._stepRetreatAnim(1 / 60);
        assert(Math.abs(stubEng.retreatOffsetY) < 1e-6 && Math.abs(stubEng.retreatRot) < 1e-6, "[Suite 9] 0-leg restore must move strictly horizontally");
      }
      assert(landCallsLegless === 0, "[Suite 9] 0-leg restore must never fire onRetreatHopLand");
      stubEng.setRetreatPose("peek", "right", { immediate: false });
      for (let f = 0; f < 25; f++) {
        stubEng._stepRetreatAnim(1 / 60);
        assert(Math.abs(stubEng.retreatOffsetY) < 1e-6 && Math.abs(stubEng.retreatRot) < 1e-6, "[Suite 9] 0-leg PEEK must stay strictly horizontal");
      }

      // PEEK -> VISIBLE tilt continuity (2 legs): zero backward sign-flip or frame-to-frame angle snap!
      dmg.repairAll(false);
      rig.update(1 / 60, 1 / 60);
      stubEng.setRetreatPose("peek", "right", { immediate: true });
      const peekStartRot = stubEng.retreatRot;
      assert(peekStartRot < -0.05, `[Suite 9] Right-edge peek should lean inward (< -0.05), got ${peekStartRot.toFixed(4)}`);
      stubEng.setRetreatPose("visible", "right", { immediate: false, hop: true });
      let prevRot = peekStartRot;
      for (let f = 0; f < 45 && stubEng._retreatAnim.active; f++) {
        stubEng._stepRetreatAnim(1 / 60);
        assert(stubEng.retreatRot <= 1e-4, `[Suite 9] Right-edge PEEK->VISIBLE must never flip backward past 0 (rot=${stubEng.retreatRot.toFixed(4)})`);
        assert(Math.abs(stubEng.retreatRot - prevRot) < 0.025, `[Suite 9] PEEK->VISIBLE rotation jump too large (${prevRot.toFixed(4)} -> ${stubEng.retreatRot.toFixed(4)})`);
        prevRot = stubEng.retreatRot;
      }

      // Restore to 1 leg intact (leg_left intact, leg_right severed) -> keeps hop/leap + 1-foot landing dust ONLY under leg_left
      dmg.repairAll(false);
      dmg._severPart("leg_right", -1, rig);
      rig.update(1 / 60, 1 / 60);
      const fcOne = stubEng.getLandingFootContact();
      assert(fcOne && fcOne.legCount === 1 && fcOne.leftIntact && !fcOne.rightIntact && fcOne.rightX === null && Number.isFinite(fcOne.leftX), "[Suite 9] 1-leg getLandingFootContact must report only intact leg_left");
      spawnedDustX.length = 0;
      WebGL2ParticleVFX.prototype.burstLandingDust.call(mockVfx, fcOne, -1, 1.0);
      assert(spawnedDustX.length >= 3 && spawnedDustX.every((x) => x > manifest.canvas.width * 0.5), `[Suite 9] 1-leg landing dust must spawn strictly under intact leg_left (xs=${spawnedDustX.map((n) => n.toFixed(0)).join(",")})`);
      stubEng.setRetreatPose("visible", "right", { immediate: true });
      stubEng.setRetreatPose("hide", "right", { immediate: false });
      assert(stubEng._retreatAnim.isHideHop, "[Suite 9] 1-leg VISIBLE->HIDE must keep normal hop-out");
      stubEng.setRetreatPose("hide", "right", { immediate: true });
      stubEng.setRetreatPose("visible", "right", { immediate: false, hop: true });
      assert(stubEng._retreatAnim.isHopOut, "[Suite 9] 1-leg HIDE->VISIBLE must keep leap-in");

      // Re-sever leg_left so subsequent 8c/8d checks see the exact same state as before
      dmg._severPart("leg_left", 1, rig);
      rig.update(1 / 60, 1 / 60);
    }

    // 8c) Jaw gets 1 slender strand; dorsal_fin gets 0 dangling cables
    dmg._severPart("jaw_lower", 1, rig);
    dmg._severPart("dorsal_fin", 1, rig);
    rig.update(1 / 60, 1 / 60);
    const jawCables = dmg.getDanglingCables().filter((c) => c.partId === "jaw_lower");
    const finCables = dmg.getDanglingCables().filter((c) => c.partId === "dorsal_fin");
    assert(jawCables.length === 1 && jawCables[0].assetId === "strand_1", "[Suite 9] Severed jaw_lower must spawn 1 slender strand_1");
    assert(finCables.length === 0, "[Suite 9] Severed dorsal_fin must spawn 0 dangling cables");

    // 8d) 1-click Repair clears all dangling cables, restores both legs & brings pelvis smoothly back to standing
    dmg.repairAll(false);
    for (let f = 0; f < 90; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.getDanglingCables().length === 0, "[Suite 9] Repair must clear all dangling cables");
    assert(eng.layerMap.get("leg_left").pose.opacity === 1 && eng.layerMap.get("leg_right").pose.opacity === 1, "[Suite 9] Repair must restore both legs");
    assert(Math.abs(eng.layerMap.get("pelvis_base").pose.ty) < 12, `[Suite 9] Repair must restore pelvis to standing height, got ty=${eng.layerMap.get("pelvis_base").pose.ty.toFixed(1)}`);

    // 8e) Arm-sleeve forearm-to-idle calibration: guard_middle forearm scar MUST stay on normal forearm (never jump onto tricep!)
    const bonesL = manifest.rigConfig.destruction.armBones.left;
    for (const [fx, fy] of [[1300, 1020], [1340, 910]]) {
      const uv = projectPointToArmSleeve(bonesL.guard_middle, fx, fy);
      assert(uv && uv.t > 0.48, `[Suite 9] guard_middle forearm (${fx},${fy}) misclassified onto upper arm (t=${uv?.t?.toFixed(3)})`);
      const idlePt = unprojectArmSleeveToPoint(bonesL.normal, uv.t, uv.s);
      assert(idlePt && idlePt.y > 960, `[Suite 9] guard_middle forearm (${fx},${fy}) mapped above elbow in normal pose (y=${idlePt?.y?.toFixed(1)})`);
    }

    // 8f) Floating armor island pruning: small disconnected exterior shard in transparent margin gets cleanly erased
    const pelvisL = eng.layerMap.get("pelvis_base");
    const smW = 40, smH = 40;
    const extData = new Uint8Array(smW * smH);
    const intData = new Uint8Array(smW * smH);
    for (let y = 10; y <= 30; y++) {
      for (let x = 10; x <= 30; x++) {
        extData[y * smW + x] = 255;
        intData[y * smW + x] = 255;
      }
    }
    for (let y = 15; y <= 20; y++) {
      for (let x = 2; x <= 6; x++) {
        extData[y * smW + x] = 255;
      }
    }
    pelvisL.texRect = [0, 0, smW * 4, smH * 4];
    pelvisL.sampleMap = { offsetX: 0, offsetY: 0, width: smW, height: smH, scale: 4, channels: 1, data: extData };
    pelvisL.internalSampleMap = { offsetX: 0, offsetY: 0, width: smW, height: smH, scale: 4, channels: 1, data: intData };
    pelvisL.internalTexture = {};
    const pSurf = dmg._ensureSurface("pelvis_base");
    const pruned = dmg._pruneFloatingArmorIslands(pSurf);
    assert(pruned >= 1, `[Suite 9] Expected floating outer armor shard to be pruned, got pruned=${pruned}`);
    const shardIdx = (Math.round((17 / smH) * pSurf.h) * pSurf.w + Math.round((4 / smW) * pSurf.w)) * 4;
    const bodyIdx = (Math.round((20 / smH) * pSurf.h) * pSurf.w + Math.round((20 / smW) * pSurf.w)) * 4;
    assert(pSurf.data[shardIdx] >= 158 && pSurf.data[bodyIdx] === 0, `[Suite 9] Island pruning must erase shard (${pSurf.data[shardIdx]}) while keeping main body intact (${pSurf.data[bodyIdx]})`);
  }

  // 9) Localized armor wear (zero cross-chest breach leak), differentiated weapon power/status, head severance + composite debris, & outer shoulder cable sockets
  {
    const { eng, rig, dmg } = createDestructionHarness();
    dmg.setAutoGuard(false);

    // 9a) Hitting left chest 4x breaches ONLY left chest; 1st hit on intact right chest MUST NOT breach!
    const leftChest = { layerId: "torso_base", zone: "chest", x: 1040, y: 720, fracX: 0.65, fracY: 0.35 };
    const rightChest = { layerId: "torso_base", zone: "chest", x: 712, y: 720, fracX: 0.35, fracY: 0.35 };
    let leftBreached = false;
    for (let i = 0; i < 4; i++) {
      const r = dmg.applyImpact(leftChest, rig, { tool: "hammer" });
      if (i === 0) assert(r && !r.didBreach, "[Suite 9] Intact left chest must resist 1st hammer hit");
      if (r?.didBreach) leftBreached = true;
    }
    assert(leftBreached, "[Suite 9] Left chest should breach after 4 concentrated hammer hits");
    const rightHit1 = dmg.applyImpact(rightChest, rig, { tool: "hammer" });
    assert(rightHit1 && !rightHit1.didBreach, "[Suite 9] Hitting intact right chest after left chest breach must NOT breach on 1st hit");
    const rightHit2 = dmg.applyImpact(rightChest, rig, { tool: "hammer" });
    assert(rightHit2 && !rightHit2.didBreach, "[Suite 9] Tough right chest armor must still hold on 2nd hammer hit");
    let rightBreached = false;
    for (let i = 0; i < 2; i++) {
      const r = dmg.applyImpact(rightChest, rig, { tool: "hammer" });
      if (r?.didBreach) rightBreached = true;
    }
    assert(rightBreached, "[Suite 9] Right chest should breach after 3-4 concentrated local hammer hits");

    // 9b) Differentiated weapon heat/status realism: shock adds far less heat than flamethrower (5 dry shock hits must NOT ignite fire!)
    dmg.repairAll(false);
    const dryChest = { layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.36 };
    for (let i = 0; i < 5; i++) {
      dmg.applyImpact(dryChest, rig, { tool: "shock" });
    }
    assert(!dmg.status.hasEffect("torso_base", "fire"), "[Suite 9] 5 dry shock hits must NOT ignite steel armor on fire");
    const shockHeat = dmg.status.partHeat.get("torso_base") || 0;
    assert(shockHeat < 30, `[Suite 9] Shock heat buildup on dry steel should stay realistic (<30), got ${shockHeat.toFixed(1)}`);

    // 9c) Head severance (`head_base`): severs whole head assembly, blinds body, spawns composite tumbling head debris + neck cables, restores on Repair
    dmg.repairAll(false);
    dmg.setTool("laser");
    for (let step = 0; step < 85 && !dmg.debris.isSevered("head_base"); step++) {
      const col = step % 5;
      const row = Math.floor(step / 5) % 5;
      dmg.applyDragTool({ layerId: "head_base", zone: "head", x: 755 + col * 62, y: 185 + row * 48, fracX: 0.5, fracY: 0.5 }, rig);
      rig.update(1 / 60, 1 / 60);
    }
    dmg.endDragTool();
    rig.update(1 / 60, 1 / 60);
    assert(dmg.debris.isSevered("head_base") && dmg.faults.headSevered && dmg.faults.blind, "[Suite 9] Sustained head_base damage must sever head and blind companion");
    for (const hid of ["head_base", "brow_l", "brow_r", "eye_iris_l", "eye_iris_r", "jaw_lower", "dorsal_fin"]) {
      assert(eng.layerMap.get(hid).pose.opacity === 0, `[Suite 9] Severed head must hide attached child layer ${hid}`);
    }
    const headDebris = dmg.getSeveredDebris().find((d) => d.partId === "head_base");
    assert(
      headDebris && Array.isArray(headDebris.renderPartIds) && headDebris.renderPartIds.includes("head_base") && headDebris.renderPartIds.includes("brow_l") && headDebris.renderPartIds.includes("jaw_lower"),
      "[Suite 9] Severed head must tumble as one composite multi-layer debris unit"
    );
    const neckCables = dmg.getDanglingCables().filter((c) => c.partId === "head_base");
    assert(neckCables.length === 5 && neckCables.every((c) => c.parentId === "neck_collar"), `[Suite 9] Severed head must spawn 5 balanced dangling cables on neck_collar, got ${neckCables.length}`);

    // 9c2) Built-in neck bore (torso_base y < 456) and upper neck_collar rim must NEVER breach into transparent background holes
    for (let h = 0; h < 6; h++) {
      dmg.applyImpact({ layerId: "torso_base", zone: "neck", x: 940, y: 340, fracX: 0.56, fracY: 0.06 }, rig, { tool: "railgun" });
      dmg.applyImpact({ layerId: "neck_collar", zone: "neck", x: 940, y: 310, fracX: 0.58, fracY: 0.22 }, rig, { tool: "railgun" });
    }
    assert(
      dmg._sampleBreachAt("torso_base", 940, 340) < 0.05 && dmg._sampleBreachAt("neck_collar", 940, 310) < 0.05,
      "[Suite 9] Neck bore and upper collar rim must stay solid (zero transparent background cutout holes)"
    );

    // 9d) Outer shoulder socket curved-root cable placement (anchored in torso_base shoulder sockets, dual-depth z=28 & z=34)
    dmg._severPart("arm_left", 1, rig);
    dmg._severPart("arm_right", -1, rig);
    const armLCables = dmg.getDanglingCables().filter((c) => c.partId === "arm_left");
    const armRCables = dmg.getDanglingCables().filter((c) => c.partId === "arm_right");
    assert(armLCables.length >= 2 && armLCables.every((c) => c.lx >= 1320 && c.baseRot < -0.5 && c.restA0 > 0.3) && armLCables.some((c) => c.z < 30), "[Suite 9] arm_left dangling cables must arch out of outer shoulder socket with dual-depth layering");
    assert(armRCables.length >= 2 && armRCables.every((c) => c.lx <= 432 && c.baseRot > 0.5 && c.restA0 > 0.3) && armRCables.some((c) => c.z < 30), "[Suite 9] arm_right dangling cables must arch out of outer shoulder socket with dual-depth layering");

    // 9d2) Normal weapon hit on torso must NOT synchronously jerk dangling wires like arms
    for (let f = 0; f < 40; f++) rig.update(1 / 60, 1 / 60);
    const prevCableV0 = armLCables[0].v0;
    dmg.applyImpact({ layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.4 }, rig, { tool: "hammer" });
    assert(Math.abs(armLCables[0].v0 - prevCableV0) < 0.05, `[Suite 9] Normal hit must NOT apply synchronous arm-flinch impulse to dangling cables (dv=${Math.abs(armLCables[0].v0 - prevCableV0).toFixed(2)})`);

    // 1-click Repair restores head + all head child layers + clears cables
    dmg.repairAll(false);
    rig.update(1 / 60, 1 / 60);
    assert(!dmg.faults.headSevered && !dmg.faults.blind, "[Suite 9] Repair must clear headSevered and blind flags");
    for (const hid of ["head_base", "brow_l", "brow_r", "eye_iris_l", "eye_iris_r", "jaw_lower", "dorsal_fin"]) {
      assert(eng.layerMap.get(hid).pose.opacity === 1, `[Suite 9] Repair must restore severed head layer ${hid} opacity to 1`);
    }

    // 9d3) Clicking an outer idle arm outside vital threat zone must keep arm in idle (zero `idle -> guard -> idle` flicker)
    dmg.setAutoGuard(true);
    dmg.updateThreatPointer(1500, 960, true);
    for (let f = 0; f < 20; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "normal", `[Suite 9] Outer arm hover should stay idle, got ${dmg.threat.armLGuardPose}`);
    dmg.applyImpact({ layerId: "arm_left", zone: "arm_left", x: 1500, y: 960, fracX: 0.72, fracY: 0.45 }, rig, { tool: "hammer" });
    for (let f = 0; f < 10; f++) rig.update(1 / 60, 1 / 60);
    assert(dmg.threat.armLGuardPose === "normal", `[Suite 9] Clicking outer idle arm must NOT flicker into guard, got ${dmg.threat.armLGuardPose}`);

    // 9e) Legless 2-leg floor slump guard height mapping & hip-core cables (persisting through hammer hits!) + wire/hose role split
    dmg.setAutoGuard(true);
    dmg._severPart("leg_left", 1, rig);
    dmg._severPart("leg_right", -1, rig);
    const hipLCables = dmg.getDanglingCables().filter((c) => c.partId === "leg_left");
    const hipRCables = dmg.getDanglingCables().filter((c) => c.partId === "leg_right");
    assert(
      hipLCables.length === 3 && hipLCables.every((c) => c.ly <= 1385 && c.height <= 235),
      `[Suite 9] leg_left hip cables must spawn 3 bundles anchored cleanly inside solid hip core (ly<=1385) and stay above knee height (h<=235), got ${hipLCables.length}`
    );
    assert(
      hipRCables.length === 3 && hipRCables.every((c) => c.ly <= 1385 && c.height <= 235),
      `[Suite 9] leg_right hip cables must spawn 3 bundles anchored cleanly inside solid hip core (ly<=1385) and stay above knee height (h<=235), got ${hipRCables.length}`
    );
    // Strict cable role separation: wires spark (no oil), hoses drip oil (no spark)
    assert(
      hipLCables.every((c) => (c.assetId.startsWith("hose") ? c.oilDrip && !c.sparkTip : c.sparkTip && !c.oilDrip)),
      "[Suite 9] Wires must spark only and hoses must drip oil only"
    );
    // Hammering the hip socket must NOT make dangling cables disappear
    for (let h = 0; h < 6; h++) {
      dmg.applyImpact({ layerId: "pelvis_base", zone: "pelvis", x: 592, y: 1372, fracX: 0.25, fracY: 0.60 }, rig, { tool: "hammer" });
    }
    for (let f = 0; f < 95; f++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.getDanglingCables().filter((c) => c.partId === "leg_right").length >= 2,
      "[Suite 9] Hip cables anchored inside solid hip core must persist through hammering"
    );

    // 9f) Powered-off (coreOffline / headSevered) hit reaction: subtle heavy-metal inertia, stronger electric shock jolt, NO tail flap on torso hits
    dmg._severPart("head_base", 1, rig);
    for (let f = 0; f < 40; f++) rig.update(1 / 60, 1 / 60);
    const prevTailV = rig.springs.tailSeg0.v;
    const prevRecoilV = rig.springs.recoil.v;
    dmg.applyImpact({ layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.4 }, rig, { tool: "hammer" });
    const hammerRecoilDv = Math.abs(rig.springs.recoil.v - prevRecoilV);
    assert(
      Math.abs(rig.springs.tailSeg0.v - prevTailV) < 0.02,
      `[Suite 9] Decapitated/powered-off torso hit must NOT flap tail (dv=${Math.abs(rig.springs.tailSeg0.v - prevTailV).toFixed(3)})`
    );
    assert(
      hammerRecoilDv > 0.8 && hammerRecoilDv < 2.2,
      `[Suite 9] Powered-off hammer hit should give subtle dead-metal recoil (0.8..2.2), got ${hammerRecoilDv.toFixed(3)}`
    );
    for (let f = 0; f < 40; f++) rig.update(1 / 60, 1 / 60);
    const preShockRecoilV = rig.springs.recoil.v;
    dmg.applyImpact({ layerId: "torso_base", zone: "chest", x: 876, y: 740, fracX: 0.5, fracY: 0.4 }, rig, { tool: "shock" });
    const shockRecoilDv = Math.abs(rig.springs.recoil.v - preShockRecoilV);
    assert(
      shockRecoilDv > hammerRecoilDv * 1.15 && shockRecoilDv < 3.4,
      `[Suite 9] Powered-off electric shock should jolt more than hammer (${hammerRecoilDv.toFixed(3)}), got ${shockRecoilDv.toFixed(3)}`
    );
    dmg.repairAll(false);
    dmg.setAutoGuard(true);
    dmg._severPart("leg_left", 1, rig);
    dmg._severPart("leg_right", -1, rig);
    for (let f = 0; f < 95; f++) rig.update(1 / 60, 1 / 60);
    const slumpY = eng.layerMap.get("pelvis_base").pose.ty;
    assert(slumpY > 490, `[Suite 9] Expected 2-leg floor slump (>490px), got ${slumpY.toFixed(1)}`);
    // Hover over the SLUMPED chest (world y = 760 + slumpY) -> body-local y ~ 760 -> guard_middle!
    dmg.updateThreatPointer(876, 760 + slumpY, true);
    for (let f = 0; f < 30; f++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.armLGuardPose === "guard_middle",
      `[Suite 9] Hovering over slumped chest must raise guard_middle (not guard_low), got ${dmg.threat.armLGuardPose}`
    );
    // Hover over the SLUMPED head (world y = 280 + slumpY) -> body-local y ~ 280 -> guard_high!
    dmg.updateThreatPointer(876, 280 + slumpY, true);
    for (let f = 0; f < 45; f++) rig.update(1 / 60, 1 / 60);
    assert(
      dmg.threat.armLGuardPose === "guard_high",
      `[Suite 9] Hovering over slumped head must raise guard_high, got ${dmg.threat.armLGuardPose}`
    );

    // 9g) Selective internal anatomy physics: chest/abs stay rigid, torso groin & pelvis stay elastic,
    // and arm/leg internals activate elastic physics on ALL exposed black muscles (including deltoid,
    // forearm, upper/outer thigh & calf previously under grey exterior armor) while locking cylinders/motors/hands/feet.
    // Also verify intact exterior outer-thigh armor silhouette outlines stay 100% rigid (0 deformation bleed).
    const intSoftEng = {
      manifest,
      canvasWidth: manifest.canvas.width,
      canvasHeight: manifest.canvas.height,
      _getInternalSoftRule: WebGL2RigEngine.prototype._getInternalSoftRule,
      _isOutsideSoftBounds: WebGL2RigEngine.prototype._isOutsideSoftBounds,
      _sampleMuscleSoftness: WebGL2RigEngine.prototype._sampleMuscleSoftness,
      _sampleInternalMuscleSoftness: WebGL2RigEngine.prototype._sampleInternalMuscleSoftness,
    };
    const buildPacked2ChMap = (layerId, useInternal) => {
      const ldef = manifest.layers.find((l) => l.id === layerId);
      const rel = useInternal ? ldef.internalFile : ldef.file;
      const img = decodeRgbaPng(fs.readFileSync(path.join(SHARK_ASSETS_DIR, rel)));
      const sm4 = buildSampleMap(img, ldef);
      const smCfg = manifest.rigConfig?.softMuscle || {};
      const [lumLo, lumHi] = smCfg.lumRange || [78, 108];
      const [steelLo, steelHi] = smCfg.coolSteelRange || [8, 14];
      const [inkLo, inkHi] = smCfg.pureInkRange || [14, 26];
      const pxCount = sm4.width * sm4.height;
      const packed = new Uint8Array(pxCount * 2);
      for (let i = 0, j = 0, k = 0; i < pxCount; i++, j += 4, k += 2) {
        const a = sm4.data[j + 3];
        packed[k] = a;
        if (a < 36) {
          packed[k + 1] = 0;
          continue;
        }
        const r = sm4.data[j], g = sm4.data[j + 1], b = sm4.data[j + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const dark = 1.0 - smoothstep(lumLo, lumHi, lum);
        const notSteel = 1.0 - smoothstep(steelLo, steelHi, b - r);
        const notInk = smoothstep(inkLo, inkHi, lum);
        packed[k + 1] = Math.round(dark * notSteel * (0.20 + 0.80 * notInk) * 255);
      }
      return {
        offsetX: sm4.offsetX,
        offsetY: sm4.offsetY,
        width: sm4.width,
        height: sm4.height,
        scale: sm4.scale,
        channels: 2,
        uniformSoft: false,
        data: packed,
      };
    };

    // Intact exterior outer thigh armor edge on leg_left & leg_right must remain 0.0 (no silhouette ink warp!)
    const legLExtMap = buildPacked2ChMap("leg_left", false);
    const legRExtMap = buildPacked2ChMap("leg_right", false);
    for (const [x, y] of [[1330, 1335], [1370, 1501], [1370, 1626]]) {
      const v = intSoftEng._sampleMuscleSoftness(legLExtMap, x, y, "leg_left");
      assert(v <= 0.05, `[Suite 9] Intact leg_left outer armor edge (${x},${y}) must stay rigid (<=0.05), got ${v.toFixed(3)}`);
    }
    for (const [x, y] of [[422, 1336], [382, 1460], [382, 1626]]) {
      const v = intSoftEng._sampleMuscleSoftness(legRExtMap, x, y, "leg_right");
      assert(v <= 0.05, `[Suite 9] Intact leg_right outer armor edge (${x},${y}) must stay rigid (<=0.05), got ${v.toFixed(3)}`);
    }
    // Inner thigh muscle on intact leg_left must still stay strongly elastic (>= 0.85)
    assert(
      intSoftEng._sampleMuscleSoftness(legLExtMap, 1020, 1542, "leg_left") >= 0.85,
      "[Suite 9] Intact leg_left inner thigh muscle must remain strongly elastic"
    );

    const torsoChestSoft = intSoftEng._sampleInternalMuscleSoftness(null, 876, 715, "torso_base");
    const torsoAbsSoft = intSoftEng._sampleInternalMuscleSoftness(null, 876, 1150, "torso_base");
    const torsoGroinSoft = intSoftEng._sampleInternalMuscleSoftness(null, 876, 1440, "torso_base");
    const pelvisIntSoft = intSoftEng._sampleInternalMuscleSoftness(null, 876, 1380, "pelvis_base");
    assert(
      torsoChestSoft === 0 && torsoAbsSoft === 0,
      `[Suite 9] Torso chest/abs internal core & fuel tank must stay rigid (0), got chest=${torsoChestSoft}, abs=${torsoAbsSoft}`
    );
    assert(
      torsoGroinSoft >= 0.99 && pelvisIntSoft === 1.0,
      `[Suite 9] Torso groin & pelvis internal must stay elastic (>=0.99), got groin=${torsoGroinSoft}, pelvis=${pelvisIntSoft}`
    );

    for (const limbId of ["arm_left", "leg_left"]) {
      const ldef = manifest.layers.find((l) => l.id === limbId);
      const sm = buildPacked2ChMap(limbId, true);
      const [bx0, by0, bx1, by1] = ldef.bbox;
      const cols = ldef.mesh.cols, rows = ldef.mesh.rows;
      let elasticCnt = 0;
      let rigidCnt = 0;
      let underArmorElasticCnt = 0;
      for (let r = 0; r <= rows; r++) {
        const py = Math.max(0, by0 - 16) + (Math.min(manifest.canvas.height, by1 + 16) - Math.max(0, by0 - 16)) * (r / rows);
        const ny = py / manifest.canvas.height;
        if (limbId === "arm_left" && (ny <= 0.205 || ny >= 0.545)) continue;
        if (limbId === "leg_left" && ny >= 0.885) continue;
        for (let c = 0; c <= cols; c++) {
          const px = Math.max(0, bx0 - 16) + (Math.min(manifest.canvas.width, bx1 + 16) - Math.max(0, bx0 - 16)) * (c / cols);
          const sx = Math.round((px - sm.offsetX) / sm.scale);
          const sy = Math.round((py - sm.offsetY) / sm.scale);
          if (sx < 0 || sx >= sm.width || sy < 0 || sy >= sm.height) continue;
          if (sm.data[(sy * sm.width + sx) * 2] < 36) continue;
          const v = intSoftEng._sampleInternalMuscleSoftness(sm, px, py, limbId);
          if (v >= 0.65) {
            elasticCnt++;
            // Verify regions previously covered by grey exterior armor (deltoid/forearm or calf) are now elastic!
            if (limbId === "arm_left" && (ny < 0.285 || ny > 0.475)) underArmorElasticCnt++;
            if (limbId === "leg_left" && ny > 0.765) underArmorElasticCnt++;
          } else if (v <= 0.15) {
            rigidCnt++;
          }
        }
      }
      assert(
        elasticCnt >= 50 && rigidCnt >= 15 && underArmorElasticCnt >= 8,
        `[Suite 9] ${limbId} internal colorMask must activate elastic black muscles including under-armor zones (elastic=${elasticCnt}, underArmor=${underArmorElasticCnt}) while locking cylinders/motors (rigid=${rigidCnt})`
      );
      // Metal hand / foot below internal bounds must stay 0.0
      const extY = limbId === "arm_left" ? 1360 : 2140;
      const extX = Math.round((bx0 + bx1) * 0.5);
      assert(
        intSoftEng._sampleInternalMuscleSoftness(sm, extX, extY, limbId) === 0,
        `[Suite 9] ${limbId} metal hand/foot internal must remain rigid (0)`
      );
    }

    // 9h) Visual pixel erosion <-> durability alignment: unbreached laser flicks drain 0 part integrity,
    // and HUD Outer Armor excludes ghost wing zones on wingless Mecha-Shark so it spans 100% -> 0%
    dmg.repairAll(false);
    dmg.setAutoGuard(false);
    dmg.setTool("laser");
    const preFlickInt = dmg._severIntegrity.arm_left;
    dmg.applyDragTool({ layerId: "arm_left", zone: "arm_left", x: 1350, y: 780, fracX: 0.5, fracY: 0.3 }, rig);
    dmg.endDragTool();
    assert(
      dmg._severIntegrity.arm_left === preFlickInt,
      `[Suite 9] Single unbreached laser flick (0 eroded pixels) must drain 0 part integrity (got ${dmg._severIntegrity.arm_left.toFixed(3)})`
    );
    for (const k of Object.keys(dmg.zones)) {
      if (k !== "wing_left" && k !== "wing_right") dmg.zones[k] = 0;
    }
    const zeroOuter = dmg.getIntegritySummary().outer;
    assert(
      zeroOuter <= 0.001,
      `[Suite 9] Outer Armor summary must reach 0% when all active Mecha-Shark zones are 0 (not stuck at 20% from ghost wings), got ${zeroOuter.toFixed(3)}`
    );
  }

  return { checks: 113 };
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf-8"));
  const canvasSize = [manifest.canvas.width, manifest.canvas.height];

  const deformableDefs = manifest.layers.filter((l) => (l.mesh?.mode || "rigid") !== "rigid");
  const meshes = deformableDefs.map((def) => {
    let sampleMap = null;
    if (def.mesh?.softMuscle) {
      const img = loadLayerPng(manifest, def.id);
      sampleMap = buildSampleMap(img, def);
    }
    return buildGridMesh(manifest, def, sampleMap);
  });

  const s1a = runSuite1A(manifest, meshes, canvasSize);
  const s1b = runSuite1B(meshes, canvasSize);
  const s2 = runSuite2Seams(manifest);
  const s3 = runSuite3Determinism(manifest);
  const s4 = runSuite4StaggeredTiming(manifest);
  const s5 = runSuite5YawAndBleed(manifest);
  const s6 = runSuite6PhaseB(manifest);
  const s7 = runSuite7QaMatrix(manifest, meshes, canvasSize);
  const s8 = runSuite8MultiCharacters();
  const s9 = runSuite9PhysicalDestruction(manifest);

  console.log("[QA PASS] Mesh Deform & Phase A/B/C Verification");
  console.log(
    `  1A Live rig sweep : ${s1a.checks} checks, inverted=${s1a.totalInverted}, minAreaRatio=${s1a.worstRatio.toFixed(3)}, maxSeamErr=${s1a.maxRigSeamErr.toFixed(5)}px`
  );
  console.log(
    `  1B Extreme sweep  : ${s1b.checks} checks, inverted=${s1b.totalInverted}, minAreaRatio(real)=${s1b.worstRealRatio.toFixed(3)}, minAreaRatio(uniform1)=${s1b.worstUniformRatio.toFixed(3)}`
  );
  for (const [id, st] of Object.entries(s1b.perLayer)) {
    console.log(
      `     - ${id.padEnd(12)}: cases=${String(st.cases).padStart(2)} realMin=${st.layerMinReal.toFixed(3)} (inv=${st.layerInvReal}) uniformMin=${st.layerMinUni.toFixed(3)} (inv=${st.layerInvUni})`
    );
  }
  console.log(`  2  Socket seams   : maxErr=${s2.maxErr.toFixed(6)}px (limit ${MAX_SEAM_ERROR_PX}px)`);
  console.log(`  3  120Hz & PRNG   : bit-identical seed=42, 60fps-vs-30fps maxDiff=${s3.maxFpsDiff.toExponential(2)}`);
  console.log(
    `  4  Stagger timing : f1 gazeDx=${s4.gazeDx1.toFixed(2)}px | f4 brow=${s4.browDiff4.toFixed(4)} lid=${s4.lidDiff4.toFixed(4)} | f7 jaw=${s4.jawDiff7.toFixed(4)} | pet brow=${s4.petBrowDiff.toFixed(4)} lid=${s4.petLidDiff.toFixed(4)}`
  );
  console.log(
    `  5  Yaw & eye bleed: minBleedMargin=${s5.minBleedMargin.toFixed(2)}px, irisWorldSX@+1=[L:${s5.posIrisCombinedL.toFixed(3)}, R:${s5.posIrisCombinedR.toFixed(3)}]`
  );
  console.log(
    `  6  Phase B physics: L/R chest=${s6.chestRatio.toFixed(1)}x thigh=${s6.thighRatio.toFixed(1)}x | tailArcErr=${s6.maxArcErr.toFixed(2)}px | viseme w[우:${s6.vU.width.toFixed(3)}, 이:${s6.vI.width.toFixed(3)}] | done[c:${s6.doneCorner.toFixed(2)}, arch:${s6.doneArch.toFixed(2)}]`
  );
  console.log(
    `  7  QA matrix (P3) : ${s7.poses} poses (9 states x 3 gazes), inverted=${s7.inverted}, minAreaRatio=${s7.minRatio.toFixed(3)}, hipSeamErr=${s7.maxHipSeamErr.toFixed(5)}px, deterministic=OK`
  );
  for (const r of s8) {
    console.log(
      `  8  Multi-char [${r.id}]: ${r.layers} layers, ${r.poses} poses, inverted=${r.inverted}, minAreaRatio=${r.minRatio.toFixed(3)}, hipSeamErr=${r.maxHipSeamErr.toFixed(5)}px, rigid+wing=OK`
    );
  }
  console.log(
    `  9  Destruction    : ${s9.checks} checks (0 fake-guard, collarbone-locked rigid guard, guard internals, severance+debris, self-aid pat/plug/brush, flamethrower, sticky bomb, hand+state guard delay, per-part status=OK)`
  );
}

main();
