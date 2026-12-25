/**
 * destruction.js — Zero-dependency 2.5D mechanical destruction, lazy per-layer damage masks,
 * shared anatomical arm-sleeve UV mapping (ready for guard_high/guard_low pose swaps),
 * active L/R defense state, and cascading mechanical fault controller for Agent Companion.
 *
 * Companion-First Invariant:
 *   When `enabled === false` (default on boot), ZERO WebGL textures and ZERO byte buffers
 *   are allocated, keeping companion-only RAM/VRAM and render cost completely untouched.
 *
 * Damage Texture RGBA Channels (per damaged layer, 1/4-scale of layer texRect):
 *   R = Breach opening mask (0 = intact exterior, 255 = breached revealing internal machinery)
 *   G = Metallic crack / fracture intensity
 *   B = Scorch / soot / carbon grime
 *   A = Live molten thermal glow (decays smoothly to 0 over ~2.2s on laser cuts & railgun rims)
 */

const DESTRUCTIBLE_LAYERS = new Set([
  "torso_base",
  "head_base",
  "jaw_lower",
  "neck_collar",
  "arm_left",
  "arm_right",
  "legs_base",
  "tail_back",
  "dorsal_fin",
  "horns",
  "wing_left",
  "wing_right",
]);

const EYE_TO_HEAD_LAYERS = new Set([
  "eye_sclera_l",
  "eye_sclera_r",
  "eye_iris_l",
  "eye_iris_r",
  "eyelid_l",
  "eyelid_r",
  "brow_l",
  "brow_r",
  "mouth_inner",
]);

export const DESTRUCTION_TOOLS = Object.freeze(["hammer", "laser", "railgun", "shock"]);

const MAX_BREACH_SITES = 16;
const MAX_ARM_STAMPS = 64;
const MASK_SCALE = 4;
// R-channel split: 0..158 (0.00..0.62) = exterior armor breach; 159..255 (0.62..1.00) = internal charring/damage
const EXT_BREACH_CAP = 0.62;
const EXT_BREACH_CAP_BYTE = 158;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : v | 0;
}

function hash2(x, y, seed) {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

function valueNoise2D(x, y, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed);
  const b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed);
  const d = hash2(xi + 1, yi + 1, seed);
  return (a + (b - a) * u) + ((c + (d - c) * u) - (a + (b - a) * u)) * v;
}

function fbmNoise2D(x, y, seed) {
  return (
    valueNoise2D(x, y, seed) * 0.56 +
    valueNoise2D(x * 2.13 + 7.1, y * 2.13 - 3.7, seed + 17.3) * 0.29 +
    valueNoise2D(x * 4.37 - 5.3, y * 4.37 + 9.2, seed + 41.9) * 0.15
  );
}

/**
 * Project a layer-local point (lx, ly) onto a 2-segment anatomical arm bone
 * (`shoulder -> elbow -> wrist`) into normalized sleeve coordinates `(t, s)`:
 *   t in [0, 1] along arm length (0 = shoulder, 0.48 = elbow, 1 = wrist/hand)
 *   s in [-1.5, 1.5] across arm width (- = inner, + = outer armor side)
 */
export function projectPointToArmSleeve(bone, lx, ly) {
  if (!bone || !bone.shoulder || !bone.elbow || !bone.wrist) return null;
  const hw = Math.max(24, Number(bone.halfWidth) || 140);
  const segs = [
    { a: bone.shoulder, b: bone.elbow, t0: 0.0, t1: 0.48 },
    { a: bone.elbow, b: bone.wrist, t0: 0.48, t1: 1.0 },
  ];

  // Prioritize forearm segment slightly when guard poses overlap upper arm
  let best = null;
  for (let i = 0; i < 2; i++) {
    const seg = segs[i];
    const ax = seg.a[0], ay = seg.a[1];
    const bx = seg.b[0], by = seg.b[1];
    const vx = bx - ax, vy = by - ay;
    const len2 = Math.max(1, vx * vx + vy * vy);
    const len = Math.sqrt(len2);
    const u = clamp(((lx - ax) * vx + (ly - ay) * vy) / len2, 0, 1);
    const px = ax + vx * u;
    const py = ay + vy * u;
    const dx = lx - px;
    const dy = ly - py;
    const dist = Math.hypot(dx, dy);
    // Outward normal: sideSign (+1 for arm_left viewer-right, -1 for arm_right viewer-left)
    const sideSign = bone.sideSign || 1;
    const nx = (-vy / len) * sideSign;
    const ny = (vx / len) * sideSign;
    const signedS = (dx * nx + dy * ny) / hw;
    const score = i === 1 && bone.forearmFront ? dist * 0.82 : dist;
    if (!best || score < best.score) {
      best = {
        t: seg.t0 + (seg.t1 - seg.t0) * u,
        s: clamp(signedS, -1.5, 1.5),
        dist,
        score,
      };
    }
  }
  return best;
}

/**
 * Unproject normalized arm sleeve coordinates `(t, s)` back into layer-local `(x, y)`
 * on any target pose (`normal`, `guard_high`, `guard_low`) using its 3-point bone.
 */
export function unprojectArmSleeveToPoint(bone, t, s) {
  if (!bone || !bone.shoulder || !bone.elbow || !bone.wrist) return null;
  const hw = Math.max(24, Number(bone.halfWidth) || 140);
  const sideSign = bone.sideSign || 1;
  const ct = clamp(t, 0, 1);
  let a, b, u;
  if (ct <= 0.48) {
    a = bone.shoulder;
    b = bone.elbow;
    u = ct / 0.48;
  } else {
    a = bone.elbow;
    b = bone.wrist;
    u = (ct - 0.48) / 0.52;
  }
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len = Math.max(1, Math.hypot(vx, vy));
  const nx = (-vy / len) * sideSign;
  const ny = (vx / len) * sideSign;
  return {
    x: a[0] + vx * u + nx * s * hw,
    y: a[1] + vy * u + ny * s * hw,
  };
}

export class DestructionController {
  constructor(engine, opts = {}) {
    this.engine = engine;
    this.onSfx = typeof opts.onSfx === "function" ? opts.onSfx : () => {};
    this.onBubble = typeof opts.onBubble === "function" ? opts.onBubble : () => {};
    this.onStateChange = typeof opts.onStateChange === "function" ? opts.onStateChange : () => {};

    this.enabled = false;
    this.tool = "hammer";
    this.autoGuard = true;

    // Lazy per-layer damage maps: layerId -> { tex, data, w, h, texRect, dirty, hasHeat, breachCount }
    this._surfaces = new Map();
    this._breachSites = [];
    this._stampSeq = 1;
    this._laserLast = null;
    this._laserSfxCooldown = 0;
    this._shockSfxCooldown = 0;
    this._bubbleCooldown = 0;
    this._hitstopTimer = 0;

    // Shared arm sleeve damage history for pose-swap sync (`normal` <-> `guard_high` <-> `guard_low`)
    this._armStamps = { left: [], right: [] };
    this._armPoses = { left: "normal", right: "normal" };
    this._armBones = { left: {}, right: {} };

    // Per-zone structural integrity (1.0 = intact -> 0.0 = critically damaged) & cascading faults
    this.zones = this._createFreshZones();
    this.faults = this._createFreshFaults();

    // Live threat & independent L/R guard state read by rig.js each frame (zero allocation)
    this.threat = {
      active: false,
      x: 876,
      y: 700,
      normX: 0.5,
      normY: 0.3,
      side: 0, // -1 = viewer-left (char right), +1 = viewer-right (char left), 0 = center
      height: "middle", // "high" | "middle" | "low"
      armLGuard: "none", // "none" | "high" | "middle" | "low"
      armRGuard: "none", // "none" | "high" | "middle" | "low"
      armLGuardPose: "normal", // active sprite pose: "normal" | "guard_high" | "guard_middle" | "guard_low"
      armRGuardPose: "normal",
      armLGuardAmt: 0, // 0..1 smooth wind-up (allows feints!)
      armRGuardAmt: 0,
      armLSwapPop: 0,  // brief spring overshoot on pose swap
      armRSwapPop: 0,
      armLGuardFlash: 0, // brief impact absorption flash
      armRGuardFlash: 0,
      braceAmt: 0, // overall defensive hunch/tuck 0..1
      braceSide: 0,
    };

    this._initCharacterBones();
  }

  _createFreshZones() {
    return {
      head: 1.0,
      chest: 1.0,
      abs: 1.0,
      arm_left: 1.0,
      arm_right: 1.0,
      legs: 1.0,
      tail: 1.0,
      wing_left: 1.0,
      wing_right: 1.0,
      fin: 1.0,
    };
  }

  _createFreshFaults() {
    return {
      opticFlicker: 0,    // 0..1 head/optic disruption
      opticGlitchTimer: 0,
      jawSlack: 0,        // 0..1 jaw servo droop
      armLDisabled: false,
      armRDisabled: false,
      overheatBoost: 0,   // 0..2 extra overheat tier pressure from torso internal hits
      shockTimer: 0,      // live electric twitch timer
      totalHits: 0,
      totalBreaches: 0,
      internalHits: 0,
    };
  }

  _initCharacterBones() {
    const manifest = this.engine?.manifest;
    const cfg = manifest?.rigConfig?.destruction?.armBones;
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    const sockets = manifest?.rigConfig?.sockets || {};

    const buildFallback = (layerId, sideSign) => {
      const layer = this.engine?.layerMap?.get(layerId);
      const bb = layer?.def?.bbox || (sideSign > 0 ? [W * 0.65, H * 0.24, W * 0.92, H * 0.62] : [W * 0.08, H * 0.24, W * 0.35, H * 0.62]);
      const sh = sideSign > 0
        ? (sockets.shoulderLeft || [bb[0] + (bb[2] - bb[0]) * 0.25, bb[1] + (bb[3] - bb[1]) * 0.14])
        : (sockets.shoulderRight || [bb[2] - (bb[2] - bb[0]) * 0.25, bb[1] + (bb[3] - bb[1]) * 0.14]);
      const midX = sideSign > 0 ? bb[0] + (bb[2] - bb[0]) * 0.68 : bb[2] - (bb[2] - bb[0]) * 0.68;
      const midY = bb[1] + (bb[3] - bb[1]) * 0.50;
      const wrX = sideSign > 0 ? bb[0] + (bb[2] - bb[0]) * 0.72 : bb[2] - (bb[2] - bb[0]) * 0.72;
      const wrY = bb[1] + (bb[3] - bb[1]) * 0.88;
      return {
        shoulder: [sh[0], sh[1]],
        elbow: [midX, midY],
        wrist: [wrX, wrY],
        halfWidth: Math.max(60, (bb[2] - bb[0]) * 0.30),
        sideSign,
        forearmFront: false,
      };
    };

    this._armBones = {
      left: {
        normal: cfg?.left?.normal || buildFallback("arm_left", 1),
        ...(cfg?.left?.guard_high ? { guard_high: { ...cfg.left.guard_high, sideSign: 1, forearmFront: true } } : {}),
        ...(cfg?.left?.guard_middle ? { guard_middle: { ...cfg.left.guard_middle, sideSign: 1, forearmFront: true } } : {}),
        ...(cfg?.left?.guard_low ? { guard_low: { ...cfg.left.guard_low, sideSign: 1, forearmFront: true } } : {}),
      },
      right: {
        normal: cfg?.right?.normal || buildFallback("arm_right", -1),
        ...(cfg?.right?.guard_high ? { guard_high: { ...cfg.right.guard_high, sideSign: -1, forearmFront: true } } : {}),
        ...(cfg?.right?.guard_middle ? { guard_middle: { ...cfg.right.guard_middle, sideSign: -1, forearmFront: true } } : {}),
        ...(cfg?.right?.guard_low ? { guard_low: { ...cfg.right.guard_low, sideSign: -1, forearmFront: true } } : {}),
      },
    };
  }

  onCharacterLoaded() {
    this.disposeSurfaces();
    this.zones = this._createFreshZones();
    this.faults = this._createFreshFaults();
    this._breachSites.length = 0;
    this._armStamps.left.length = 0;
    this._armStamps.right.length = 0;
    this._armPoses.left = "normal";
    this._armPoses.right = "normal";
    this._laserLast = null;
    this._initCharacterBones();
    this._resetThreat();
    this.onStateChange(this.getSnapshot());
  }

  _resetThreat() {
    const t = this.threat;
    t.active = false;
    t.armLGuard = "none";
    t.armRGuard = "none";
    t.armLGuardPose = "normal";
    t.armRGuardPose = "normal";
    t.armLGuardAmt = 0;
    t.armRGuardAmt = 0;
    t.armLSwapPop = 0;
    t.armRSwapPop = 0;
    t.armLGuardFlash = 0;
    t.armRGuardFlash = 0;
    t.braceAmt = 0;
    t.braceSide = 0;
    this._armPoses.left = "normal";
    this._armPoses.right = "normal";
    if (this.engine && typeof this.engine.setLayerPose === "function") {
      this.engine.setLayerPose("arm_left", "normal");
      this.engine.setLayerPose("arm_right", "normal");
    }
  }

  setEnabled(on) {
    const next = Boolean(on);
    if (next === this.enabled) return;
    this.enabled = next;
    if (next) {
      if (this.engine && typeof this.engine.ensureInternalTexturesLoaded === "function") {
        this.engine.ensureInternalTexturesLoaded();
      }
    } else {
      this._laserLast = null;
      this._resetThreat();
      // Release all GPU damage & internal textures when turning OFF so companion-only RAM/VRAM returns to baseline
      this.repairAll(false);
      if (this.engine && typeof this.engine.disposeInternalTextures === "function") {
        this.engine.disposeInternalTextures();
      }
    }
    this.onStateChange(this.getSnapshot());
  }

  setTool(toolId) {
    if (!DESTRUCTION_TOOLS.includes(toolId)) return;
    this.tool = toolId;
    this._laserLast = null;
    this.onStateChange(this.getSnapshot());
  }

  setAutoGuard(on) {
    this.autoGuard = Boolean(on);
    if (!this.autoGuard) {
      this.threat.armLGuard = "none";
      this.threat.armRGuard = "none";
    }
    this.onStateChange(this.getSnapshot());
  }

  hasAnyDamage() {
    return this._surfaces.size > 0 || this.faults.totalHits > 0;
  }

  getHitstopActive() {
    return this._hitstopTimer > 0.001;
  }

  getSnapshot() {
    return {
      enabled: this.enabled,
      tool: this.tool,
      autoGuard: this.autoGuard,
      hasDamage: this.hasAnyDamage(),
      totalHits: this.faults.totalHits,
      totalBreaches: this.faults.totalBreaches,
      internalHits: this.faults.internalHits,
      armLDisabled: this.faults.armLDisabled,
      armRDisabled: this.faults.armRDisabled,
      zones: { ...this.zones },
    };
  }

  disposeSurfaces() {
    const gl = this.engine?.gl;
    for (const surf of this._surfaces.values()) {
      if (gl && surf.tex) {
        gl.deleteTexture(surf.tex);
      }
      surf.tex = null;
      surf.data = null;
    }
    this._surfaces.clear();
  }

  repairAll(withEffects = true) {
    const hadDamage = this.hasAnyDamage();
    this.disposeSurfaces();
    this.zones = this._createFreshZones();
    this.faults = this._createFreshFaults();
    this._breachSites.length = 0;
    this._armStamps.left.length = 0;
    this._armStamps.right.length = 0;
    this._laserLast = null;
    this._hitstopTimer = 0;
    this.threat.armLGuardFlash = 0;
    this.threat.armRGuardFlash = 0;

    if (withEffects && hadDamage) {
      this.onSfx("dmg_repair", {});
      const vfx = this.engine?.vfx;
      if (vfx && typeof vfx.burstRepairShimmer === "function") {
        vfx.burstRepairShimmer();
      }
      this.onBubble("repaired");
    }
    this.onStateChange(this.getSnapshot());
  }

  /**
   * Look up WebGL damage texture for a given layer (returns null when intact or disabled -> 0 GPU cost).
   */
  getLayerDamageTexture(layerId) {
    if (!this.enabled) return null;
    const surf = this._surfaces.get(layerId);
    if (!surf) return null;
    if (surf.dirty) {
      this._uploadSurface(surf);
    }
    return surf.tex;
  }

  _ensureSurface(layerId) {
    let surf = this._surfaces.get(layerId);
    if (surf) return surf;
    const layer = this.engine?.layerMap?.get(layerId);
    const gl = this.engine?.gl;
    if (!layer || !gl) return null;

    const tr = layer.texRect || [0, 0, this.engine.canvasWidth, this.engine.canvasHeight];
    const w = clamp(Math.round(tr[2] / MASK_SCALE), 64, 512);
    const h = clamp(Math.round(tr[3] / MASK_SCALE), 64, 512);
    const data = new Uint8Array(w * h * 4);

    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.bindTexture(gl.TEXTURE_2D, null);

    surf = {
      layerId,
      tex,
      data,
      w,
      h,
      texRect: [tr[0], tr[1], tr[2], tr[3]],
      dirty: false,
      hasHeat: false,
      breachCount: 0,
    };
    this._surfaces.set(layerId, surf);
    return surf;
  }

  _uploadSurface(surf) {
    const gl = this.engine?.gl;
    if (!gl || !surf?.tex || !surf.data) return;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, surf.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, surf.w, surf.h, gl.RGBA, gl.UNSIGNED_BYTE, surf.data);
    gl.bindTexture(gl.TEXTURE_2D, null);
    surf.dirty = false;
  }

  _localToMask(surf, lx, ly) {
    const [rx, ry, rw, rh] = surf.texRect;
    const u = (lx - rx) / Math.max(1, rw);
    const v = (ly - ry) / Math.max(1, rh);
    return {
      mx: u * surf.w,
      my: v * surf.h,
      scaleX: surf.w / Math.max(1, rw),
      scaleY: surf.h / Math.max(1, rh),
    };
  }

  _sampleBreachAt(layerId, lx, ly) {
    const surf = this._surfaces.get(layerId);
    if (!surf || !surf.data) return 0;
    const { mx, my } = this._localToMask(surf, lx, ly);
    const ix = clamp(Math.round(mx), 0, surf.w - 1);
    const iy = clamp(Math.round(my), 0, surf.h - 1);
    return surf.data[(iy * surf.w + ix) * 4] / 255.0;
  }

  _sampleCrackAt(layerId, lx, ly) {
    const surf = this._surfaces.get(layerId);
    if (!surf || !surf.data) return 0;
    const { mx, my } = this._localToMask(surf, lx, ly);
    const ix = clamp(Math.round(mx), 0, surf.w - 1);
    const iy = clamp(Math.round(my), 0, surf.h - 1);
    return surf.data[(iy * surf.w + ix) * 4 + 1] / 255.0;
  }

  _paintCrackLine(surf, x0, y0, x1, y1, strength, widthPx = 1.15) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(2, Math.ceil(Math.hypot(dx, dy) * 1.4));
    const { data, w, h } = surf;
    const r = Math.ceil(widthPx);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = x0 + dx * t;
      const cy = y0 + dy * t;
      const fade = 1.0 - t * 0.55;
      const ix0 = Math.max(0, Math.floor(cx - r));
      const ix1 = Math.min(w - 1, Math.ceil(cx + r));
      const iy0 = Math.max(0, Math.floor(cy - r));
      const iy1 = Math.min(h - 1, Math.ceil(cy + r));
      for (let py = iy0; py <= iy1; py++) {
        for (let px = ix0; px <= ix1; px++) {
          const dist = Math.hypot(px - cx, py - cy);
          if (dist > widthPx) continue;
          const fall = 1.0 - dist / widthPx;
          const add = Math.round(strength * fade * fall * 255);
          const idx = (py * w + px) * 4 + 1;
          if (data[idx] < add) data[idx] = clampByte(Math.max(data[idx], add));
        }
      }
    }
  }

  _paintSpiderwebCracks(surf, mx, my, radiusMask, rays, seed, strength = 0.92) {
    for (let i = 0; i < rays; i++) {
      let ang = (i / rays) * Math.PI * 2 + (hash2(i, seed, 1.3) - 0.5) * 0.55;
      let px = mx;
      let py = my;
      const totalLen = radiusMask * (0.65 + hash2(i, seed, 4.7) * 0.65);
      const segs = 4;
      for (let k = 0; k < segs; k++) {
        ang += (hash2(i * 11 + k, seed, 7.1) - 0.5) * 0.58;
        const segLen = (totalLen / segs) * (0.75 + hash2(k, i + seed, 2.9) * 0.5);
        const nx = px + Math.cos(ang) * segLen;
        const ny = py + Math.sin(ang) * segLen;
        this._paintCrackLine(surf, px, py, nx, ny, strength * (1.0 - k * 0.16), k === 0 ? 1.45 : 1.05);
        // Occasional short side fork
        if (k === 1 && hash2(i, k, seed + 13) > 0.48) {
          const forkAng = ang + (hash2(i, seed, 19.2) > 0.5 ? 0.68 : -0.68);
          this._paintCrackLine(
            surf,
            nx,
            ny,
            nx + Math.cos(forkAng) * segLen * 0.85,
            ny + Math.sin(forkAng) * segLen * 0.85,
            strength * 0.62,
            0.9
          );
        }
        px = nx;
        py = ny;
      }
    }
  }

  /**
   * Stamp an organic irregular sheared-armor breach (2D FBM noise + elliptical impact tilt),
   * progressive exposed-internal charring (`internalDamageDelta`), scorch halo, and optional thermal rim.
   */
  _stampSurface(surf, lx, ly, spec) {
    const { mx, my, scaleX, scaleY } = this._localToMask(surf, lx, ly);
    const scale = (scaleX + scaleY) * 0.5;
    const breachR = (spec.breachRadiusPx || 0) * scale;
    const internalR = (spec.internalRadiusPx || breachR * 0.92) * scale;
    const scorchR = (spec.scorchRadiusPx || 0) * scale;
    const heatR = (spec.heatRadiusPx || 0) * scale;
    const crackR = (spec.crackRadiusPx || 0) * scale;
    const seed = spec.seed || ++this._stampSeq;
    const internalDelta = spec.internalDamageDelta || 0;

    const maxR = Math.ceil(Math.max(breachR * 1.48, internalR * 1.35, scorchR, heatR, 2));
    const { data, w, h } = surf;
    const ix0 = Math.max(0, Math.floor(mx - maxR));
    const ix1 = Math.min(w - 1, Math.ceil(mx + maxR));
    const iy0 = Math.max(0, Math.floor(my - maxR));
    const iy1 = Math.min(h - 1, Math.ceil(my + maxR));

    // Random elliptical impact orientation + 2D spatial FBM noise for natural torn-metal edges (no star petals!)
    const tilt = hash2(seed, lx * 0.013, ly * 0.017) * Math.PI * 2;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const aspect = 0.78 + hash2(seed + 5.1, ly * 0.011, lx * 0.019) * 0.44;
    const invAspect = 1.0 / aspect;
    const jagAmp = spec.jaggedness ?? 0.46;
    const noiseFreq = 2.1 / Math.max(4.0, breachR || internalR || 8.0);
    // 2 random asymmetric chip directions so impacts tear slightly unevenly like real fractured plates
    const chipAng1 = hash2(seed, 3.7, 9.1) * Math.PI * 2;
    const chipAng2 = chipAng1 + 1.4 + hash2(seed, 8.3, 2.4) * 2.1;

    for (let py = iy0; py <= iy1; py++) {
      const dy = py - my;
      for (let px = ix0; px <= ix1; px++) {
        const dx = px - mx;
        const dist = Math.hypot(dx, dy);
        if (dist > maxR) continue;
        const idx = (py * w + px) * 4;
        const prevR = data[idx];

        // Rotated elliptical distance warped by 3-octave 2D FBM value noise
        const rx = (dx * cosT + dy * sinT) * aspect;
        const ry = (-dx * sinT + dy * cosT) * invAspect;
        const ellipDist = Math.hypot(rx, ry);
        const fbm = fbmNoise2D(px * noiseFreq, py * noiseFreq, seed) - 0.5;
        const ang = Math.atan2(dy, dx);
        const chip =
          Math.max(0, Math.cos(ang - chipAng1) - 0.62) * 0.34 +
          Math.max(0, Math.cos(ang - chipAng2) - 0.68) * 0.28;

        if (breachR > 0.5) {
          const effR = breachR * (1.0 + fbm * jagAmp * 2.0 + chip);
          if (ellipDist < effR * 1.22) {
            const norm = ellipDist / Math.max(0.5, effR);
            const bVal = clamp(1.0 - (norm - 0.74) / 0.36, 0, 1) * (spec.breachStrength ?? 1.0);
            const bByte = clampByte(Math.round(bVal * EXT_BREACH_CAP_BYTE));
            // Exterior breach never exceeds EXT_BREACH_CAP_BYTE (158) so fresh breaches reveal clean internals
            if (bByte > data[idx]) data[idx] = bByte;
          }
        }

        // Progressive damage on already-exposed internals (R in [158..255]): chars/blackens without cutting holes
        if (internalDelta > 0.01 && internalR > 0.5 && prevR >= EXT_BREACH_CAP_BYTE - 18) {
          const effIR = internalR * (1.0 + fbm * 0.75);
          if (ellipDist < effIR * 1.15) {
            const fall = clamp(1.0 - (ellipDist / Math.max(0.5, effIR)) * 0.85, 0, 1);
            const addBytes = Math.round(fall * internalDelta * (255 - EXT_BREACH_CAP_BYTE));
            const baseR = Math.max(prevR, EXT_BREACH_CAP_BYTE);
            data[idx] = clampByte(baseR + addBytes);
          }
        }

        if (scorchR > 0.5 && dist < scorchR) {
          const sNoise = 0.82 + (fbm + 0.5) * 0.36;
          const fall = Math.pow(1.0 - dist / scorchR, 1.35) * sNoise;
          const sByte = clampByte(Math.round(fall * (spec.scorchStrength ?? 0.75) * 255));
          data[idx + 2] = clampByte(Math.max(data[idx + 2], sByte));
        }

        if (heatR > 0.5 && dist < heatR) {
          const hNorm = dist / heatR;
          const hFall = spec.heatRing
            ? Math.exp(-Math.pow((hNorm - 0.78) * 3.4, 2))
            : Math.pow(1.0 - hNorm, 1.2);
          const hByte = clampByte(Math.round(hFall * (spec.heatStrength ?? 1.0) * 255));
          if (hByte > data[idx + 3]) {
            data[idx + 3] = hByte;
            surf.hasHeat = true;
          }
        }
      }
    }

    if (crackR > 1.0 && (spec.crackRays || 0) > 0) {
      this._paintSpiderwebCracks(surf, mx, my, crackR, spec.crackRays, seed, spec.crackStrength ?? 0.9);
    }

    surf.dirty = true;
  }

  /**
   * Synchronize recorded arm-sleeve damage stamps & breach emitters onto a target pose
   * (`normal`, `guard_high`, `guard_middle`, `guard_low`) after `engine.setLayerPose()` updates `texRect`.
   */
  setArmGuardPose(side, poseName) {
    const key = side === "left" ? "left" : "right";
    if (this._armPoses[key] === poseName) return;
    this._armPoses[key] = poseName;
    const bone = this._armBones[key]?.[poseName] || this._armBones[key]?.normal;
    const layerId = key === "left" ? "arm_left" : "arm_right";
    const layer = this.engine?.layerMap?.get(layerId);

    // Re-anchor any active arm breach particle emitters along the shared (t, s) sleeve
    if (bone) {
      for (let i = 0; i < this._breachSites.length; i++) {
        const b = this._breachSites[i];
        if (b.layerId === layerId && b.sleeveT !== undefined && b.sleeveS !== undefined) {
          const pt = unprojectArmSleeveToPoint(bone, b.sleeveT, b.sleeveS);
          if (pt) {
            b.lx = pt.x;
            b.ly = pt.y;
          }
        }
      }
    }

    const surf = this._surfaces.get(layerId);
    if (!surf) return;
    if (layer?.texRect) {
      surf.texRect = [layer.texRect[0], layer.texRect[1], layer.texRect[2], layer.texRect[3]];
    }
    surf.data.fill(0);
    surf.hasHeat = false;
    if (bone && this._armStamps[key].length > 0) {
      for (const rec of this._armStamps[key]) {
        const pt = unprojectArmSleeveToPoint(bone, rec.t, rec.s);
        if (pt) this._stampSurface(surf, pt.x, pt.y, rec.spec);
      }
    }
    surf.dirty = true;
  }

  _recordArmSleeveStamp(layerId, lx, ly, spec) {
    const key = layerId === "arm_left" ? "left" : layerId === "arm_right" ? "right" : null;
    if (!key) return;
    const activePose = this._armPoses[key] || "normal";
    const bone = this._armBones[key]?.[activePose] || this._armBones[key]?.normal;
    if (!bone) return;
    const uv = projectPointToArmSleeve(bone, lx, ly);
    if (!uv) return;
    const list = this._armStamps[key];
    if (list.length >= MAX_ARM_STAMPS) list.shift();
    // Strip transient molten heat glow from archived sleeve stamps so guard pose switches never re-ignite old scars
    list.push({
      t: uv.t,
      s: uv.s,
      spec: {
        ...spec,
        heatRadiusPx: 0,
        heatStrength: 0,
      },
    });
  }

  _resolveTargetLayer(hit) {
    if (!hit) return null;
    if (DESTRUCTIBLE_LAYERS.has(hit.layerId)) {
      return { layerId: hit.layerId, lx: hit.x, ly: hit.y, zone: hit.zone };
    }
    if (EYE_TO_HEAD_LAYERS.has(hit.layerId)) {
      const headLayer = this.engine?.layerMap?.get("head_base");
      if (headLayer) {
        // Convert world point from eye layer into head_base local coordinates
        const worldPt = this.engine.transformLayerPoint(hit.layerId, hit.x, hit.y);
        const inv = this.engine._getInvWorldMat(headLayer);
        return {
          layerId: "head_base",
          lx: inv[0] * worldPt.x + inv[3] * worldPt.y + inv[6],
          ly: inv[1] * worldPt.x + inv[4] * worldPt.y + inv[7],
          zone: "head",
          hitOptic: hit.layerId.startsWith("eye_") || hit.layerId.startsWith("eyelid_"),
        };
      }
    }
    return null;
  }

  _zoneKeyFor(layerId, zone) {
    if (layerId === "head_base" || layerId === "jaw_lower" || layerId === "neck_collar") return "head";
    if (layerId === "arm_left") return "arm_left";
    if (layerId === "arm_right") return "arm_right";
    if (layerId === "legs_base") return "legs";
    if (layerId === "tail_back") return "tail";
    if (layerId === "wing_left") return "wing_left";
    if (layerId === "wing_right") return "wing_right";
    if (layerId === "dorsal_fin" || layerId === "horns") return "fin";
    if (zone === "abs" || zone === "pelvis") return "abs";
    return "chest";
  }

  _registerBreachSite(layerId, lx, ly) {
    // Merge nearby breach sites so emitter count stays crisp & bounded
    for (let i = 0; i < this._breachSites.length; i++) {
      const b = this._breachSites[i];
      if (b.layerId === layerId && Math.hypot(b.lx - lx, b.ly - ly) < 75) {
        b.intensity = Math.min(1.5, b.intensity + 0.35);
        return;
      }
    }
    if (this._breachSites.length >= MAX_BREACH_SITES) {
      this._breachSites.shift();
    }
    const site = {
      layerId,
      lx,
      ly,
      intensity: 1.0,
      sparkAcc: 0.4,
      smokeAcc: 0.2,
      oilAcc: 0.0,
    };
    const armKey = layerId === "arm_left" ? "left" : layerId === "arm_right" ? "right" : null;
    if (armKey) {
      const activePose = this._armPoses[armKey] || "normal";
      const bone = this._armBones[armKey]?.[activePose] || this._armBones[armKey]?.normal;
      const uv = bone ? projectPointToArmSleeve(bone, lx, ly) : null;
      if (uv) {
        site.sleeveT = uv.t;
        site.sleeveS = uv.s;
      }
    }
    this._breachSites.push(site);
  }

  /**
   * Update active weapon hover position for independent L/R guard anticipation.
   */
  updateThreatPointer(canvasX, canvasY, active) {
    const t = this.threat;
    if (!this.enabled || !active) {
      t.active = false;
      t.armLGuard = "none";
      t.armRGuard = "none";
      return;
    }
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    t.active = true;
    t.x = canvasX;
    t.y = canvasY;
    t.normX = clamp(canvasX / W, 0, 1);
    t.normY = clamp(canvasY / H, 0, 1);

    const dxCenter = t.normX - 0.5;
    t.side = dxCenter < -0.06 ? -1 : dxCenter > 0.06 ? 1 : 0;
    t.height = t.normY < 0.255 ? "high" : t.normY < 0.425 ? "middle" : "low";

    if (!this.autoGuard) {
      t.armLGuard = "none";
      t.armRGuard = "none";
      return;
    }

    // Threat within upper/mid/lower body engagement box triggers independent 3-height L/R guard
    const inThreatZone = t.normX >= 0.14 && t.normX <= 0.86 && t.normY >= 0.05 && t.normY <= 0.64;
    if (!inThreatZone) {
      t.armLGuard = "none";
      t.armRGuard = "none";
      return;
    }

    const wantL = !this.faults.armLDisabled && (t.side >= 0 || this.faults.armRDisabled);
    const wantR = !this.faults.armRDisabled && (t.side <= 0 || this.faults.armLDisabled);
    t.armLGuard = wantL ? t.height : "none";
    t.armRGuard = wantR ? t.height : "none";
  }

  _checkGuardIntercept(target) {
    if (!this.autoGuard) return null;
    if (target.layerId !== "torso_base" && target.layerId !== "head_base" && target.layerId !== "neck_collar") {
      return null;
    }
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    const worldPt = this.engine.transformLayerPoint(target.layerId, target.lx, target.ly);
    const nx = worldPt.x / W;
    const ny = worldPt.y / H;

    // Only intercept upper/mid/lower torso & head when the corresponding arm has finished winding up (>= 0.60)
    if (ny > 0.62) return null;

    const preferLeft = nx >= 0.5;
    const canL = !this.faults.armLDisabled && this.threat.armLGuard !== "none" && this.threat.armLGuardAmt >= 0.60;
    const canR = !this.faults.armRDisabled && this.threat.armRGuard !== "none" && this.threat.armRGuardAmt >= 0.60;

    let guardSide = null;
    if (preferLeft && canL) guardSide = "left";
    else if (!preferLeft && canR) guardSide = "right";
    else if (Math.abs(nx - 0.5) < 0.10) {
      if (canL) guardSide = "left";
      else if (canR) guardSide = "right";
    }
    if (!guardSide) return null;

    // Redirect impact onto the guarding arm's active-pose forearm armor!
    const armId = guardSide === "left" ? "arm_left" : "arm_right";
    const activePose = this._armPoses[guardSide] || "normal";
    const armBone = this._armBones[guardSide]?.[activePose] || this._armBones[guardSide]?.normal;
    const forearmT = ny < 0.255 ? 0.78 : ny < 0.425 ? 0.72 : 0.68;
    const armPt = armBone ? unprojectArmSleeveToPoint(armBone, forearmT, 0.30) : null;
    if (!armPt) return null;
    return {
      side: guardSide,
      layerId: armId,
      lx: armPt.x,
      ly: armPt.y,
      zone: armId,
      worldPt,
    };
  }

  /**
   * Apply a discrete weapon impact (hammer, railgun, shock click) on a hitTest result.
   * Returns a structured outcome object so rig.js & vfx.js react cleanly.
   */
  applyImpact(hit, rig = null, opts = {}) {
    if (!this.enabled || !hit) return null;
    const tool = opts.tool || this.tool;
    const rawTarget = this._resolveTargetLayer(hit);
    if (!rawTarget) return null;

    // Check if strike directly hit a raised guarding arm OR an active defending arm intercepts the blow
    let target = rawTarget;
    let guarded = false;
    let guardSide = null;
    if (
      (rawTarget.layerId === "arm_left" && this._armPoses.left !== "normal") ||
      (rawTarget.layerId === "arm_right" && this._armPoses.right !== "normal")
    ) {
      if (tool === "hammer" || tool === "railgun") {
        guarded = true;
        guardSide = rawTarget.layerId === "arm_left" ? "left" : "right";
        if (guardSide === "left") this.threat.armLGuardFlash = 1.0;
        else this.threat.armRGuardFlash = 1.0;
      }
    } else if (tool === "hammer" || tool === "railgun") {
      const intercept = this._checkGuardIntercept(rawTarget);
      if (intercept) {
        guarded = true;
        guardSide = intercept.side;
        target = {
          layerId: intercept.layerId,
          lx: intercept.lx,
          ly: intercept.ly,
          zone: intercept.zone,
          hitOptic: false,
        };
        if (guardSide === "left") this.threat.armLGuardFlash = 1.0;
        else this.threat.armRGuardFlash = 1.0;
      }
    }

    const surf = this._ensureSurface(target.layerId);
    if (!surf) return null;

    const prevBreach = this._sampleBreachAt(target.layerId, target.lx, target.ly);
    const prevCrack = this._sampleCrackAt(target.layerId, target.lx, target.ly);
    const isInternalHit = prevBreach >= EXT_BREACH_CAP * 0.76;
    const zoneKey = this._zoneKeyFor(target.layerId, target.zone);

    let spec = null;
    let damageDelta = 0.14;
    let didBreach = false;
    let hitstopSec = 0;

    if (tool === "hammer") {
      // Progressive high-res damage: 1st hit cracks & dents -> 2nd hit shatters exterior -> 3rd+ chars/crushes internals
      const shouldBreach = isInternalHit || prevCrack >= 0.30 || this.zones[zoneKey] < 0.72 || (!guarded && prevCrack >= 0.18);
      didBreach = shouldBreach && !isInternalHit;
      damageDelta = guarded ? 0.22 : (isInternalHit ? 0.24 : 0.16);
      hitstopSec = guarded ? 0.032 : (didBreach || isInternalHit ? 0.052 : 0.028);
      spec = {
        seed: ++this._stampSeq,
        breachRadiusPx: shouldBreach ? (guarded ? 46 : 62) : 0,
        breachStrength: shouldBreach ? 1.0 : 0,
        internalRadiusPx: isInternalHit ? (guarded ? 44 : 58) : 0,
        internalDamageDelta: isInternalHit ? (guarded ? 0.42 : 0.62) : 0,
        crackRadiusPx: guarded ? 95 : 132,
        crackRays: guarded ? 6 : 8,
        crackStrength: 0.95,
        scorchRadiusPx: guarded ? 74 : (isInternalHit ? 112 : 98),
        scorchStrength: isInternalHit ? 0.78 : 0.42,
        heatRadiusPx: shouldBreach ? 68 : 0,
        heatStrength: shouldBreach ? 0.45 : 0,
        heatRing: true,
        jaggedness: 0.48,
      };
    } else if (tool === "railgun") {
      didBreach = !isInternalHit;
      damageDelta = guarded ? 0.32 : (isInternalHit ? 0.30 : 0.24);
      hitstopSec = 0.045;
      spec = {
        seed: ++this._stampSeq,
        breachRadiusPx: guarded ? 38 : 48,
        breachStrength: 1.0,
        internalRadiusPx: isInternalHit ? (guarded ? 42 : 52) : 0,
        internalDamageDelta: isInternalHit ? 0.85 : 0,
        crackRadiusPx: 148,
        crackRays: 9,
        crackStrength: 1.0,
        scorchRadiusPx: isInternalHit ? 108 : 92,
        scorchStrength: isInternalHit ? 0.90 : 0.76,
        heatRadiusPx: 62,
        heatStrength: 1.0,
        heatRing: true,
        jaggedness: 0.36,
      };
    } else if (tool === "shock") {
      didBreach = false;
      damageDelta = isInternalHit ? 0.26 : 0.08;
      hitstopSec = 0.018;
      spec = {
        seed: ++this._stampSeq,
        breachRadiusPx: isInternalHit ? 26 : 0,
        breachStrength: isInternalHit ? 0.95 : 0,
        internalRadiusPx: isInternalHit ? 54 : 0,
        internalDamageDelta: isInternalHit ? 0.55 : 0,
        crackRadiusPx: 96,
        crackRays: 5,
        crackStrength: 0.58,
        scorchRadiusPx: 105,
        scorchStrength: isInternalHit ? 0.88 : 0.72,
        heatRadiusPx: 46,
        heatStrength: 0.38,
        heatRing: false,
        jaggedness: 0.44,
      };
    } else if (tool === "laser") {
      didBreach = !isInternalHit;
      damageDelta = isInternalHit ? 0.10 : 0.07;
      spec = {
        seed: ++this._stampSeq,
        breachRadiusPx: 26,
        breachStrength: 1.0,
        internalRadiusPx: isInternalHit ? 28 : 0,
        internalDamageDelta: isInternalHit ? 0.45 : 0,
        crackRadiusPx: 42,
        crackRays: 3,
        crackStrength: 0.52,
        scorchRadiusPx: 54,
        scorchStrength: 0.85,
        heatRadiusPx: 38,
        heatStrength: 1.0,
        heatRing: false,
        jaggedness: 0.30,
      };
    }

    if (spec) {
      this._stampSurface(surf, target.lx, target.ly, spec);
      this._recordArmSleeveStamp(target.layerId, target.lx, target.ly, spec);
    }

    this.zones[zoneKey] = clamp(this.zones[zoneKey] - damageDelta, 0, 1);
    this.faults.totalHits++;
    if (didBreach) {
      surf.breachCount++;
      this.faults.totalBreaches++;
      this._registerBreachSite(target.layerId, target.lx, target.ly);
    }
    if (isInternalHit) {
      this.faults.internalHits++;
    }
    if (hitstopSec > this._hitstopTimer) {
      this._hitstopTimer = hitstopSec;
    }

    // Trigger cascading mechanical faults when internals are struck or limbs fail
    let newlyDisabledArm = null;
    if (zoneKey === "arm_left" && !this.faults.armLDisabled && (this.zones.arm_left <= 0.18 || (isInternalHit && this.zones.arm_left <= 0.48))) {
      this.faults.armLDisabled = true;
      this.threat.armLGuard = "none";
      newlyDisabledArm = "left";
    }
    if (zoneKey === "arm_right" && !this.faults.armRDisabled && (this.zones.arm_right <= 0.18 || (isInternalHit && this.zones.arm_right <= 0.48))) {
      this.faults.armRDisabled = true;
      this.threat.armRGuard = "none";
      newlyDisabledArm = "right";
    }
    if (zoneKey === "head" && (rawTarget.hitOptic || isInternalHit || this.zones.head < 0.65 || tool === "shock")) {
      this.faults.opticFlicker = clamp(this.faults.opticFlicker + (isInternalHit || tool === "shock" ? 0.42 : 0.22), 0, 1);
      this.faults.opticGlitchTimer = Math.max(this.faults.opticGlitchTimer, isInternalHit ? 1.8 : 0.9);
      if (this.zones.head < 0.50 || isInternalHit) {
        this.faults.jawSlack = clamp(this.faults.jawSlack + 0.28, 0, 1);
      }
    }
    if ((zoneKey === "chest" || zoneKey === "abs") && (isInternalHit || this.zones[zoneKey] < 0.45)) {
      this.faults.overheatBoost = clamp(this.faults.overheatBoost + (isInternalHit ? 0.65 : 0.30), 0, 2.0);
    }
    if (tool === "shock") {
      this.faults.shockTimer = Math.max(this.faults.shockTimer, isInternalHit ? 1.35 : 0.72);
      this.faults.opticFlicker = clamp(this.faults.opticFlicker + (isInternalHit ? 0.38 : 0.18), 0, 1);
      this.faults.opticGlitchTimer = Math.max(this.faults.opticGlitchTimer, 0.95);
    }

    // World coordinates for VFX & directional recoil
    const worldPt = this.engine.transformLayerPoint(target.layerId, target.lx, target.ly);
    const dirX = worldPt.x >= (this.engine.canvasWidth || 1752) * 0.5 ? -1 : 1;

    // Emit high-res VFX burst
    const vfx = this.engine?.vfx;
    if (vfx && typeof vfx.spawnDamageImpact === "function") {
      vfx.spawnDamageImpact(worldPt.x, worldPt.y, {
        tool,
        guarded,
        didBreach,
        isInternalHit,
        dirX,
      });
    }

    // Play layered procedural SFX
    if (guarded) {
      this.onSfx("dmg_guard", {});
    } else if (tool === "hammer") {
      this.onSfx("dmg_hammer", { breach: didBreach });
    } else if (tool === "railgun") {
      this.onSfx("dmg_railgun", {});
    } else if (tool === "shock") {
      if (this._shockSfxCooldown <= 0) {
        this.onSfx("dmg_shock", {});
        this._shockSfxCooldown = 0.22;
      }
    }
    if (didBreach && !guarded) {
      this.onSfx("dmg_breach", {});
    } else if (isInternalHit || newlyDisabledArm) {
      this.onSfx("dmg_fault", {});
    }

    // Drive physical recoil & expression in rig.js
    if (rig && typeof rig.handleDamageImpact === "function") {
      rig.handleDamageImpact({
        zone: zoneKey,
        layerId: target.layerId,
        tool,
        guarded,
        guardSide,
        didBreach,
        isInternalHit,
        newlyDisabledArm,
        worldX: worldPt.x,
        worldY: worldPt.y,
        fracX: hit.fracX ?? 0.5,
        fracY: hit.fracY ?? 0.5,
      });
    }

    // Concise diegetic status bubble on key milestones (rate-limited so it never spams)
    if (this._bubbleCooldown <= 0) {
      if (newlyDisabledArm) {
        this.onBubble(newlyDisabledArm === "left" ? "arm_left_fail" : "arm_right_fail");
        this._bubbleCooldown = 4.2;
      } else if (isInternalHit && this.faults.internalHits === 1) {
        this.onBubble("internal_hit");
        this._bubbleCooldown = 4.5;
      } else if (didBreach && this.faults.totalBreaches === 1) {
        this.onBubble("armor_breach");
        this._bubbleCooldown = 4.0;
      } else if (guarded && this.faults.totalHits <= 2) {
        this.onBubble("guard_block");
        this._bubbleCooldown = 4.0;
      }
    }

    this.onStateChange(this.getSnapshot());
    return { guarded, didBreach, isInternalHit, newlyDisabledArm, layerId: target.layerId, zone: zoneKey };
  }

  /**
   * Apply continuous drag stroke (Laser Cutter or Arc Taser drag).
   */
  applyDragTool(hit, rig = null) {
    if (!this.enabled || !hit) {
      this._laserLast = null;
      return;
    }
    if (this.tool !== "laser" && this.tool !== "shock") return;

    const target = this._resolveTargetLayer(hit);
    if (!target) {
      this._laserLast = null;
      return;
    }
    const surf = this._ensureSurface(target.layerId);
    if (!surf) return;

    const prev = this._laserLast && this._laserLast.layerId === target.layerId ? this._laserLast : null;
    const dist = prev ? Math.hypot(target.lx - prev.lx, target.ly - prev.ly) : 999;
    const minStep = this.tool === "laser" ? 14 : 38;
    if (dist < minStep) return;

    if (this.tool === "laser") {
      // Interpolate smooth molten laser seam along drag segment (re-tracing breaches chars internals)
      const steps = prev ? clamp(Math.ceil(dist / 16), 1, 10) : 1;
      for (let i = 1; i <= steps; i++) {
        const u = prev ? i / steps : 1;
        const sx = prev ? prev.lx + (target.lx - prev.lx) * u : target.lx;
        const sy = prev ? prev.ly + (target.ly - prev.ly) * u : target.ly;
        const alreadyBreached = this._sampleBreachAt(target.layerId, sx, sy) >= EXT_BREACH_CAP * 0.76;
        const spec = {
          seed: ++this._stampSeq,
          breachRadiusPx: 20,
          breachStrength: 1.0,
          internalRadiusPx: alreadyBreached ? 22 : 0,
          internalDamageDelta: alreadyBreached ? 0.32 : 0,
          crackRadiusPx: 28,
          crackRays: 2,
          crackStrength: 0.45,
          scorchRadiusPx: 44,
          scorchStrength: 0.82,
          heatRadiusPx: 32,
          heatStrength: 1.0,
          heatRing: false,
          jaggedness: 0.28,
        };
        this._stampSurface(surf, sx, sy, spec);
        if (i === steps) this._recordArmSleeveStamp(target.layerId, sx, sy, spec);
      }

      const zoneKey = this._zoneKeyFor(target.layerId, target.zone);
      this.zones[zoneKey] = clamp(this.zones[zoneKey] - 0.035, 0, 1);
      this.faults.totalHits++;
      if (surf.breachCount === 0 || dist > 65) {
        surf.breachCount++;
        this.faults.totalBreaches++;
        this._registerBreachSite(target.layerId, target.lx, target.ly);
      }
      if (zoneKey === "arm_left" && !this.faults.armLDisabled && this.zones.arm_left <= 0.18) {
        this.faults.armLDisabled = true;
        this.threat.armLGuard = "none";
      }
      if (zoneKey === "arm_right" && !this.faults.armRDisabled && this.zones.arm_right <= 0.18) {
        this.faults.armRDisabled = true;
        this.threat.armRGuard = "none";
      }

      const worldPt = this.engine.transformLayerPoint(target.layerId, target.lx, target.ly);
      const vfx = this.engine?.vfx;
      if (vfx && typeof vfx.spawnDamageImpact === "function") {
        vfx.spawnDamageImpact(worldPt.x, worldPt.y, {
          tool: "laser",
          guarded: false,
          didBreach: true,
          isInternalHit: false,
          dirX: prev ? Math.sign(target.lx - prev.lx) || 1 : 1,
        });
      }
      if (this._laserSfxCooldown <= 0) {
        this.onSfx("dmg_laser", {});
        this._laserSfxCooldown = 0.11;
      }
      if (rig && typeof rig.handleDamageImpact === "function") {
        rig.handleDamageImpact({
          zone: zoneKey,
          layerId: target.layerId,
          tool: "laser",
          guarded: false,
          didBreach: false,
          isInternalHit: false,
          worldX: worldPt.x,
          worldY: worldPt.y,
          fracX: hit.fracX ?? 0.5,
          fracY: hit.fracY ?? 0.5,
          continuous: true,
        });
      }
      this._laserLast = { layerId: target.layerId, lx: target.lx, ly: target.ly };
      this.onStateChange(this.getSnapshot());
    } else {
      // Shock drag pulses
      this.applyImpact(hit, rig, { tool: "shock" });
      this._laserLast = { layerId: target.layerId, lx: target.lx, ly: target.ly };
    }
  }

  endDragTool() {
    this._laserLast = null;
  }

  /**
   * Step thermal ember cooling, guard reaction wind-up, fault timers, and breach-anchored VFX emitters.
   */
  update(dt) {
    if (!this.enabled) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));

    if (this._hitstopTimer > 0) this._hitstopTimer = Math.max(0, this._hitstopTimer - safeDt);
    if (this._laserSfxCooldown > 0) this._laserSfxCooldown = Math.max(0, this._laserSfxCooldown - safeDt);
    if (this._shockSfxCooldown > 0) this._shockSfxCooldown = Math.max(0, this._shockSfxCooldown - safeDt);
    if (this._bubbleCooldown > 0) this._bubbleCooldown = Math.max(0, this._bubbleCooldown - safeDt);
    if (this.faults.opticGlitchTimer > 0) this.faults.opticGlitchTimer = Math.max(0, this.faults.opticGlitchTimer - safeDt);
    if (this.faults.shockTimer > 0) this.faults.shockTimer = Math.max(0, this.faults.shockTimer - safeDt);

    // 1. Smooth independent 3-height L/R guard wind-up (~0.19s rise so fast feints can slip through!)
    const t = this.threat;
    const riseRate = 5.2;
    const fallRate = 3.4;
    const targetL = t.armLGuard !== "none" && !this.faults.armLDisabled ? 1.0 : 0.0;
    const targetR = t.armRGuard !== "none" && !this.faults.armRDisabled ? 1.0 : 0.0;
    t.armLGuardAmt = clamp(t.armLGuardAmt + (targetL > t.armLGuardAmt ? riseRate : -fallRate) * safeDt, 0, 1);
    t.armRGuardAmt = clamp(t.armRGuardAmt + (targetR > t.armRGuardAmt ? riseRate : -fallRate) * safeDt, 0, 1);
    if (t.armLGuardFlash > 0) t.armLGuardFlash = Math.max(0, t.armLGuardFlash - safeDt * 4.5);
    if (t.armRGuardFlash > 0) t.armRGuardFlash = Math.max(0, t.armRGuardFlash - safeDt * 4.5);
    if (t.armLSwapPop > 0) t.armLSwapPop = Math.max(0, t.armLSwapPop - safeDt * 6.4);
    if (t.armRSwapPop > 0) t.armRSwapPop = Math.max(0, t.armRSwapPop - safeDt * 6.4);

    // Swap dedicated guard arm sprites (`guard_high` | `guard_middle` | `guard_low`) independently per side
    if (this.engine && typeof this.engine.setLayerPose === "function") {
      const candL =
        !this.faults.armLDisabled && t.armLGuard !== "none" && t.armLGuardAmt >= 0.36
          ? `guard_${t.armLGuard}`
          : "normal";
      const wantPoseL = this.engine.hasLayerPose("arm_left", candL) ? candL : "normal";
      if (wantPoseL !== this._armPoses.left) {
        this.engine.setLayerPose("arm_left", wantPoseL);
        this.setArmGuardPose("left", wantPoseL);
        t.armLSwapPop = 1.0;
      }
      t.armLGuardPose = this._armPoses.left;

      const candR =
        !this.faults.armRDisabled && t.armRGuard !== "none" && t.armRGuardAmt >= 0.36
          ? `guard_${t.armRGuard}`
          : "normal";
      const wantPoseR = this.engine.hasLayerPose("arm_right", candR) ? candR : "normal";
      if (wantPoseR !== this._armPoses.right) {
        this.engine.setLayerPose("arm_right", wantPoseR);
        this.setArmGuardPose("right", wantPoseR);
        t.armRSwapPop = 1.0;
      }
      t.armRGuardPose = this._armPoses.right;
    }

    const wantBrace = t.active && this.autoGuard && (t.armLGuard !== "none" || t.armRGuard !== "none") ? 1.0 : 0.0;
    t.braceAmt += (wantBrace - t.braceAmt) * (1 - Math.exp(-7.5 * safeDt));
    const wantSide = t.active ? t.side : 0;
    t.braceSide += (wantSide - t.braceSide) * (1 - Math.exp(-8.0 * safeDt));

    // 2. Cool down glowing molten thermal pixels (alpha channel) cleanly
    const coolDrop = Math.max(1, Math.round(safeDt * 125));
    for (const surf of this._surfaces.values()) {
      if (!surf.hasHeat || !surf.data) continue;
      let anyHot = false;
      const data = surf.data;
      for (let i = 3; i < data.length; i += 4) {
        const v = data[i];
        if (v > 0) {
          const nv = v > coolDrop ? v - coolDrop : 0;
          data[i] = nv;
          if (nv > 0) anyHot = true;
        }
      }
      surf.hasHeat = anyHot;
      surf.dirty = true;
    }

    // 3. Emit continuous breach-anchored sparks, smoke wisps & dark oil droplets
    const vfx = this.engine?.vfx;
    if (vfx && typeof vfx.spawnBreachLeak === "function" && this._breachSites.length > 0) {
      for (let i = 0; i < this._breachSites.length; i++) {
        const b = this._breachSites[i];
        const inten = b.intensity;
        b.sparkAcc += safeDt * (0.65 * inten);
        b.smokeAcc += safeDt * (1.05 * inten);
        b.oilAcc += safeDt * (0.45 * inten);

        let worldPt = null;
        if (b.sparkAcc >= 1.0) {
          b.sparkAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          vfx.spawnBreachLeak(worldPt.x, worldPt.y, "spark", inten);
        }
        if (b.smokeAcc >= 1.0) {
          b.smokeAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          vfx.spawnBreachLeak(worldPt.x, worldPt.y, "smoke", inten);
        }
        if (b.oilAcc >= 1.0) {
          b.oilAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          vfx.spawnBreachLeak(worldPt.x, worldPt.y, "oil", inten);
        }
      }
    }
  }
}
