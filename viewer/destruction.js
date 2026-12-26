/**
 * destruction.js — Zero-dependency 2.5D physical mechanical destruction, real-time mouse-tracking
 * guard pursuit (ZERO fake damage redirection), individual L/R optic destruction & blindness
 * with delayed post-hit reactive guard, localized internal components (power core, fuel tank,
 * jaw servo, arm actuators), short-circuit stuns, and shared arm-sleeve UV sync.
 *
 * Companion-First Invariant:
 *   When `enabled === false` (default on boot), ZERO WebGL textures and ZERO byte buffers
 *   are allocated, keeping companion-only RAM/VRAM and render cost completely untouched.
 *
 * Damage Texture RGBA Channels (per damaged layer, 1/4-scale of layer texRect):
 *   R = 0..158: exterior armor breach opening; 159..255: exposed internal charring/crush
 *   G = Metallic crack / fracture intensity
 *   B = Scorch / soot / carbon grime
 *   A = Live molten thermal glow (decays smoothly to 0 over ~2.2s on laser cuts & railgun rims)
 */

import {
  DESTRUCTION_TOOLS,
  registerDamageType,
  getDamageType,
  listDamageTypes,
  registerDestructionTool,
  getDestructionTool,
  listDestructionTools,
  getDestructionToolIds,
} from "./destruction-tools.js";
import {
  PartStatusManager,
  registerStatusEffect,
  getStatusEffect,
  listStatusEffects,
  PART_ADJACENCY,
} from "./destruction-status.js";
import {
  SEVERABLE_PARTS,
  SEVERABLE_PART_IDS,
  SeveredDebrisManager,
  OrdnanceManager,
} from "./destruction-physics.js";

export {
  DESTRUCTION_TOOLS,
  registerDamageType,
  getDamageType,
  listDamageTypes,
  registerDestructionTool,
  getDestructionTool,
  listDestructionTools,
  getDestructionToolIds,
  PartStatusManager,
  registerStatusEffect,
  getStatusEffect,
  listStatusEffects,
  PART_ADJACENCY,
  SEVERABLE_PARTS,
  SEVERABLE_PART_IDS,
  SeveredDebrisManager,
  OrdnanceManager,
};

const DESTRUCTIBLE_LAYERS = new Set([
  "torso_base",
  "head_base",
  "brow_l",
  "brow_r",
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

const EYE_LEFT_DIRECT_LAYERS = new Set(["eye_sclera_l", "eye_iris_l", "eyelid_l"]);
const EYE_RIGHT_DIRECT_LAYERS = new Set(["eye_sclera_r", "eye_iris_r", "eyelid_r"]);

const EYE_TO_HEAD_LAYERS = new Set([
  "eye_sclera_l",
  "eye_sclera_r",
  "eye_iris_l",
  "eye_iris_r",
  "eyelid_l",
  "eyelid_r",
  "mouth_inner",
]);

const MAX_BREACH_SITES = 16;
const MAX_ARM_STAMPS = 64;
const MASK_SCALE = 4;
// R-channel split: 0..158 (0.00..0.62) = exterior armor breach; 159..255 (0.62..1.00) = internal charring/damage
const EXT_BREACH_CAP = 0.62;
const EXT_BREACH_CAP_BYTE = 158;

// MDS-aligned physical defense timings
const PREEMPTIVE_HOLD_SEC = 0.48;
const BLIND_REACTION_LATENCY_SEC = 0.16;
const BLIND_GUARD_HOLD_SEC = 2.65;
const ONE_EYE_BLIND_SIDE_HESITATION_SEC = 0.20;
const POSE_SWITCH_COOLDOWN_SEC = 0.14;
const BASE_GUARD_TRACK_SPEED_PX = 1750; // Fast enough to follow steady aim, slow enough to beat with quick feints

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : v | 0;
}

function wrapAngle(a) {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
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
  return a + (b - a) * u + (c + (d - c) * u - (a + (b - a) * u)) * v;
}

function fbmNoise2D(x, y, seed) {
  return (
    valueNoise2D(x, y, seed) * 0.56 +
    valueNoise2D(x * 2.13 + 7.1, y * 2.13 - 3.7, seed + 17.3) * 0.29 +
    valueNoise2D(x * 4.37 - 5.3, y * 4.37 + 9.2, seed + 41.9) * 0.15
  );
}

function pointInRectPad(x, y, rect, pad = 0) {
  if (!rect) return false;
  return x >= rect[0] - pad && x <= rect[2] + pad && y >= rect[1] - pad && y <= rect[3] + pad;
}

function distToRect(x, y, rect) {
  if (!rect) return Infinity;
  const cx = clamp(x, rect[0], rect[2]);
  const cy = clamp(y, rect[1], rect[3]);
  return Math.hypot(x - cx, y - cy);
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
 * on any target pose (`normal`, `guard_high`, `guard_middle`, `guard_low`) using its 3-point bone.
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
    this.errorStressCracks = false;
    this._cosmeticStressActive = false;
    this._cosmeticStressCount = 0;
    this._stressTimer = 0;
    this._lastStressState = "idle";

    // Lazy per-layer damage maps: layerId -> { tex, data, w, h, texRect, dirty, hasHeat, breachCount }
    this._surfaces = new Map();
    this._breachSites = [];
    this._stampSeq = 1;
    this._dragLast = null;
    this._toolSfxCooldowns = new Map();
    this._bubbleCooldown = 0;
    this._hitstopTimer = 0;
    this._hitstopCooldown = 0;
    this._projectArmPoint = projectPointToArmSleeve;

    // Shared arm sleeve damage history for pose-swap sync (`normal` <-> `guard_high` <-> `guard_middle` <-> `guard_low`)
    this._armStamps = { left: [], right: [] };
    this._armPoses = { left: "normal", right: "normal" };
    this._armBones = { left: {}, right: {} };
    this._guardCalib = { left: {}, right: {} };
    this._componentRects = {};

    // Per-zone structural integrity (1.0 = intact -> 0.0 = critically damaged)
    this.zones = this._createFreshZones();
    // Localized internal components (aligned to character internal anatomy)
    this.components = this._createFreshComponents();
    // Per-part MDS-style status effect engine (`short_circuit`, `fire`, `oil_leak`)
    this.status = new PartStatusManager(this);
    // Phase D4: 2D severed limb debris + ballistic attached ordnance (sticky bombs)
    this.debris = new SeveredDebrisManager();
    this.ordnance = new OrdnanceManager();
    this._severIntegrity = this._createFreshSeverIntegrity();
    this.selfAid = this._createFreshSelfAid();
    // Cascading mechanical faults read by rig.js & index.html
    this.faults = this._createFreshFaults();

    // Per-arm live physical pursuit state (no fake teleportation!)
    this._armPursuit = {
      left: this._createArmPursuitState("left"),
      right: this._createArmPursuitState("right"),
    };
    this._preemptiveHoldTimer = 0;
    this._lastSeenThreatX = 876;
    this._lastSeenThreatY = 700;
    this._blindSideHesitation = { left: 0, right: 0 };
    this._blindReaction = {
      pending: false,
      active: false,
      delayTimer: 0,
      holdTimer: 0,
      x: 876,
      y: 700,
    };

    // Live threat & independent L/R physical guard state read by rig.js each frame (zero allocation)
    this.threat = {
      active: false,
      visionActive: false, // True only while cursor is visible to working optics
      x: 876,
      y: 700,
      normX: 0.5,
      normY: 0.3,
      side: 0,
      height: "middle",
      armLGuard: "none",
      armRGuard: "none",
      armLGuardPose: "normal",
      armRGuardPose: "normal",
      armLGuardAmt: 0,
      armRGuardAmt: 0,
      armLRot: 0,
      armRRot: 0,
      armLTx: 0,
      armLTy: 0,
      armRTx: 0,
      armRTy: 0,
      armLAimX: 1120,
      armLAimY: 825,
      armRAimX: 632,
      armRAimY: 825,
      armLSwapPop: 0,
      armRSwapPop: 0,
      armLGuardFlash: 0,
      armRGuardFlash: 0,
      braceAmt: 0,
      braceSide: 0,
      braceCrouchY: 0,
      blindGuardActive: false,
      blindReactionPending: false,
      blindTargetX: 876,
      blindTargetY: 700,
    };

    this._initCharacterConfig();
  }

  _createArmPursuitState(side) {
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    return {
      side,
      engage: 0,
      aimX: side === "left" ? W * 0.64 : W * 0.36,
      aimY: H * 0.36,
      rot: 0,
      tx: 0,
      ty: 0,
      poseLockTimer: 0,
    };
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

  _createFreshComponents() {
    return {
      optic_l: { hp: 1.0, broken: false, layerId: "head_base" },
      optic_r: { hp: 1.0, broken: false, layerId: "head_base" },
      jaw_servo: { hp: 1.0, broken: false, layerId: "jaw_lower" },
      power_core: { hp: 1.0, broken: false, layerId: "torso_base" },
      fuel_tank: { hp: 1.0, broken: false, fuel: 1.0, leaking: false, ruptured: false, layerId: "torso_base" },
      arm_l_actuator: { hp: 1.0, broken: false, layerId: "arm_left" },
      arm_r_actuator: { hp: 1.0, broken: false, layerId: "arm_right" },
    };
  }

  _createFreshSeverIntegrity() {
    return {
      arm_left: 1.0,
      arm_right: 1.0,
      tail_back: 1.0,
      dorsal_fin: 1.0,
      jaw_lower: 1.0,
    };
  }

  _createFreshSelfAid() {
    return {
      action: "none", // "none" | "brush_off" | "pat_fire" | "plug_leak"
      armSide: null,  // "left" | "right" | null
      targetPartId: null,
      targetX: 876,
      targetY: 820,
      phase: 0,
      patAcc: 0,
      plugActive: false,
      bubbleSentFor: null,
    };
  }

  _createFreshFaults() {
    return {
      opticL: 1.0,
      opticR: 1.0,
      opticLBroken: false,
      opticRBroken: false,
      blind: false,
      coreOffline: false,
      opticFlicker: 0,
      opticLFlicker: 0,
      opticRFlicker: 0,
      opticGlitchTimer: 0,
      jawSlack: 0,
      browLDamage: 0,
      browRDamage: 0,
      armLDisabled: false,
      armRDisabled: false,
      armLSevered: false,
      armRSevered: false,
      armLDamageFactor: 0, // 0..1 degrades servo speed & adds tremor before full disable
      armRDamageFactor: 0,
      overheatBoost: 0,
      fuelLevel: 1.0,
      oilLeakActive: false,
      shortCircuitLevel: 0,
      shortCircuitStunTimer: 0,
      shockTimer: 0,
      partStatus: this.status ? this.status.flags : null,
      severedParts: {
        arm_left: false,
        arm_right: false,
        tail_back: false,
        dorsal_fin: false,
        jaw_lower: false,
      },
      selfAidAction: "none",
      selfAidSide: null,
      selfAidPhase: 0,
      totalHits: 0,
      totalBreaches: 0,
      internalHits: 0,
    };
  }

  _initCharacterConfig() {
    const manifest = this.engine?.manifest;
    const cfg = manifest?.rigConfig?.destruction;
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    const sockets = manifest?.rigConfig?.sockets || {};

    // 1. Arm bones for shared (t, s) sleeve projection
    const buildFallbackBone = (layerId, sideSign) => {
      const layer = this.engine?.layerMap?.get(layerId);
      const bb =
        layer?.def?.bbox ||
        (sideSign > 0
          ? [W * 0.65, H * 0.24, W * 0.92, H * 0.62]
          : [W * 0.08, H * 0.24, W * 0.35, H * 0.62]);
      const sh =
        sideSign > 0
          ? sockets.shoulderLeft || [bb[0] + (bb[2] - bb[0]) * 0.25, bb[1] + (bb[3] - bb[1]) * 0.14]
          : sockets.shoulderRight || [bb[2] - (bb[2] - bb[0]) * 0.25, bb[1] + (bb[3] - bb[1]) * 0.14];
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

    const boneCfg = cfg?.armBones;
    this._armBones = {
      left: {
        normal: boneCfg?.left?.normal || buildFallbackBone("arm_left", 1),
        ...(boneCfg?.left?.guard_high ? { guard_high: { ...boneCfg.left.guard_high, sideSign: 1, forearmFront: true } } : {}),
        ...(boneCfg?.left?.guard_middle ? { guard_middle: { ...boneCfg.left.guard_middle, sideSign: 1, forearmFront: true } } : {}),
        ...(boneCfg?.left?.guard_low ? { guard_low: { ...boneCfg.left.guard_low, sideSign: 1, forearmFront: true } } : {}),
      },
      right: {
        normal: boneCfg?.right?.normal || buildFallbackBone("arm_right", -1),
        ...(boneCfg?.right?.guard_high ? { guard_high: { ...boneCfg.right.guard_high, sideSign: -1, forearmFront: true } } : {}),
        ...(boneCfg?.right?.guard_middle ? { guard_middle: { ...boneCfg.right.guard_middle, sideSign: -1, forearmFront: true } } : {}),
        ...(boneCfg?.right?.guard_low ? { guard_low: { ...boneCfg.right.guard_low, sideSign: -1, forearmFront: true } } : {}),
      },
    };

    // 2. Per-pose distortion-free rigid rotation anchored to collarbone seam (0px collarbone detachment, 0% warping)
    const armLLayer = this.engine?.layerMap?.get("arm_left");
    const armRLayer = this.engine?.layerMap?.get("arm_right");
    const pivL = armLLayer?.pivotPx || [W * 0.7, H * 0.27];
    const pivR = armRLayer?.pivotPx || [W * 0.3, H * 0.27];
    const gc = cfg?.guardCalibration;

    const buildPoseCalib = (side, poseName, defaultShield, rotRange) => {
      const custom = gc?.[side]?.[poseName];
      if (custom && custom.rotRange) return custom;
      const bone = this._armBones[side]?.[poseName];
      const shield = custom?.shield || (bone
        ? [
            bone.elbow[0] * 0.22 + bone.wrist[0] * 0.78,
            bone.elbow[1] * 0.22 + bone.wrist[1] * 0.78,
          ]
        : defaultShield);
      return { shield, rotRange };
    };

    this._guardCalib = {
      left: {
        pivot: [pivL[0], pivL[1]],
        collarAnchor: gc?.left?.collarAnchor || [pivL[0] + 34.0, pivL[1] - 115.0],
        guard_high: buildPoseCalib("left", "guard_high", [W * 0.58, H * 0.18], [-0.15, 0.14]),
        guard_middle: buildPoseCalib("left", "guard_middle", [W * 0.63, H * 0.35], [-0.14, 0.18]),
        guard_low: buildPoseCalib("left", "guard_low", [W * 0.68, H * 0.53], [-0.12, 0.18]),
        normal: buildPoseCalib("left", "normal", [W * 0.80, H * 0.48], [-0.10, 0.16]),
      },
      right: {
        pivot: [pivR[0], pivR[1]],
        collarAnchor: gc?.right?.collarAnchor || [pivR[0] - 34.0, pivR[1] - 115.0],
        guard_high: buildPoseCalib("right", "guard_high", [W * 0.42, H * 0.18], [-0.14, 0.15]),
        guard_middle: buildPoseCalib("right", "guard_middle", [W * 0.37, H * 0.35], [-0.18, 0.14]),
        guard_low: buildPoseCalib("right", "guard_low", [W * 0.32, H * 0.53], [-0.18, 0.12]),
        normal: buildPoseCalib("right", "normal", [W * 0.20, H * 0.48], [-0.16, 0.10]),
      },
    };

    // 3. Localized internal component hitboxes (manifest-defined or auto-derived from layer bboxes)
    const compCfg = cfg?.components || {};
    const scleraL = this.engine?.layerMap?.get("eye_sclera_l")?.def?.bbox;
    const scleraR = this.engine?.layerMap?.get("eye_sclera_r")?.def?.bbox;
    const torsoBb = this.engine?.layerMap?.get("torso_base")?.def?.bbox || [W * 0.22, H * 0.12, W * 0.78, H * 0.68];
    const jawBb = this.engine?.layerMap?.get("jaw_lower")?.def?.bbox || [W * 0.41, H * 0.11, W * 0.59, H * 0.20];
    const tw = torsoBb[2] - torsoBb[0];
    const th = torsoBb[3] - torsoBb[1];

    this._componentRects = {
      optic_l: compCfg.optic_l || scleraL || [W * 0.535, H * 0.098, W * 0.568, H * 0.124],
      optic_r: compCfg.optic_r || scleraR || [W * 0.432, H * 0.098, W * 0.465, H * 0.124],
      jaw_servo: compCfg.jaw_servo || jawBb,
      power_core: compCfg.power_core || [
        torsoBb[0] + tw * 0.25,
        torsoBb[1] + th * 0.23,
        torsoBb[0] + tw * 0.75,
        torsoBb[1] + th * 0.46,
      ],
      fuel_tank: compCfg.fuel_tank || [
        torsoBb[0] + tw * 0.29,
        torsoBb[1] + th * 0.55,
        torsoBb[0] + tw * 0.71,
        torsoBb[1] + th * 0.80,
      ],
    };
  }

  isSupported() {
    return Boolean(this.engine?.manifest?.rigConfig?.destruction);
  }

  onCharacterLoaded() {
    this.disposeSurfaces();
    this.zones = this._createFreshZones();
    this.components = this._createFreshComponents();
    this.status.clear();
    this.debris.clear();
    this.ordnance.clear();
    this._severIntegrity = this._createFreshSeverIntegrity();
    this.selfAid = this._createFreshSelfAid();
    this.faults = this._createFreshFaults();
    this._breachSites.length = 0;
    this._armStamps.left.length = 0;
    this._armStamps.right.length = 0;
    this._armPoses.left = "normal";
    this._armPoses.right = "normal";
    this._dragLast = null;
    this._hitstopTimer = 0;
    this._hitstopCooldown = 0;
    this._toolSfxCooldowns.clear();
    this._cosmeticStressActive = false;
    this._cosmeticStressCount = 0;
    this._stressTimer = 0;
    if (!this.isSupported() && this.enabled) {
      this.enabled = false;
      if (this.engine && typeof this.engine.disposeInternalTextures === "function") {
        this.engine.disposeInternalTextures();
      }
    }
    this._initCharacterConfig();
    this._resetThreat();
    this.onStateChange(this.getSnapshot());
  }

  _resetThreat() {
    const t = this.threat;
    t.active = false;
    t.visionActive = false;
    t.armLGuard = "none";
    t.armRGuard = "none";
    t.armLGuardPose = "normal";
    t.armRGuardPose = "normal";
    t.armLGuardAmt = 0;
    t.armRGuardAmt = 0;
    t.armLRot = 0;
    t.armRRot = 0;
    t.armLTx = 0;
    t.armLTy = 0;
    t.armRTx = 0;
    t.armRTy = 0;
    t.armLSwapPop = 0;
    t.armRSwapPop = 0;
    t.armLGuardFlash = 0;
    t.armRGuardFlash = 0;
    t.braceAmt = 0;
    t.braceSide = 0;
    t.braceCrouchY = 0;
    t.blindGuardActive = false;
    t.blindReactionPending = false;
    this._preemptiveHoldTimer = 0;
    this._blindSideHesitation.left = 0;
    this._blindSideHesitation.right = 0;
    this._blindReaction.pending = false;
    this._blindReaction.active = false;
    this._blindReaction.delayTimer = 0;
    this._blindReaction.holdTimer = 0;
    this._armPursuit.left = this._createArmPursuitState("left");
    this._armPursuit.right = this._createArmPursuitState("right");
    this._armPoses.left = "normal";
    this._armPoses.right = "normal";
    if (this.engine && typeof this.engine.setLayerPose === "function") {
      this.engine.setLayerPose("arm_left", "normal");
      this.engine.setLayerPose("arm_right", "normal");
    }
  }

  setEnabled(on) {
    const next = Boolean(on) && this.isSupported();
    if (next === this.enabled) return;
    this.enabled = next;
    if (next) {
      if (this.engine && typeof this.engine.ensureInternalTexturesLoaded === "function") {
        this.engine.ensureInternalTexturesLoaded();
      }
    } else {
      this._dragLast = null;
      this._resetThreat();
      this.repairAll(false);
      if (this.engine && typeof this.engine.disposeInternalTextures === "function") {
        this.engine.disposeInternalTextures();
      }
    }
    this.onStateChange(this.getSnapshot());
  }

  setErrorStressCracks(on) {
    const next = Boolean(on);
    if (next === this.errorStressCracks) return;
    this.errorStressCracks = next;
    if (!next && this._cosmeticStressActive) {
      this._clearCosmeticStressCracks(false);
    }
    this.onStateChange(this.getSnapshot());
  }

  _clearCosmeticStressCracks(withShimmer = false) {
    const hadCosmetic = this._cosmeticStressActive || this._cosmeticStressCount > 0;
    this._cosmeticStressActive = false;
    this._cosmeticStressCount = 0;
    this._stressTimer = 0;
    if (!hadCosmetic) return;
    // Only dispose surfaces if no manual interactive player damage is active
    if (!this.enabled || (this.faults.totalHits === 0 && !this.debris.hasAnySevered())) {
      this.disposeSurfaces();
      if (withShimmer && this.engine?.vfx?.burstRepairShimmer) {
        this.engine.vfx.burstRepairShimmer();
      }
    }
    this.onStateChange(this.getSnapshot());
  }

  _stampCosmeticStressCrack(stageIdx) {
    // Calibrated cosmetic stress fissure anchors across Mecha-Shark's upper armor plates
    // (purely cosmetic cracks + fleeting thermal glow; zero breaches, zero component damage)
    const anchors = [
      { layerId: "torso_base", lx: 876, ly: 660, r: 108, rays: 6 },
      { layerId: "neck_collar", lx: 790, ly: 430, r: 84, rays: 5 },
      { layerId: "head_base", lx: 942, ly: 292, r: 62, rays: 4 },
      { layerId: "torso_base", lx: 740, ly: 760, r: 112, rays: 6 },
      { layerId: "arm_left", lx: 1320, ly: 590, r: 90, rays: 5 },
      { layerId: "arm_right", lx: 432, ly: 590, r: 90, rays: 5 },
    ];
    const a = anchors[stageIdx % anchors.length];
    if (this.debris.isSevered(a.layerId)) return;
    const surf = this._ensureSurface(a.layerId);
    if (!surf) return;
    this._stampSurface(surf, a.lx, a.ly, {
      breachRadiusPx: 0,
      breachStrength: 0,
      crackRadiusPx: a.r,
      crackRays: a.rays,
      crackStrength: 0.92,
      scorchRadiusPx: a.r * 0.55,
      scorchStrength: 0.36,
      heatRadiusPx: a.r * 0.42,
      heatStrength: 0.72,
      heatRing: false,
      seed: 700 + stageIdx * 37,
    });
    this._cosmeticStressActive = true;
    const worldPt = this.engine?.transformLayerPoint?.(a.layerId, a.lx, a.ly);
    if (worldPt && this.engine?.vfx?.spawnBreachLeak) {
      this.engine.vfx.spawnBreachLeak(worldPt.x, worldPt.y, "spark", 0.75);
    }
  }

  /**
   * Phase D5: Optional agent `error` / overheat cosmetic stress-crack driver (Mecha-Shark only).
   * Runs even while full Destruction Mode is OFF (allocating zero internal/guard textures),
   * and auto-repairs cleanly when the agent reaches `done`.
   */
  updateAgentStress(dt, rig) {
    if (!this.errorStressCracks || !this.isSupported() || !rig) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const state = rig.stateName || "idle";
    const overheat = rig.overheatTier || 0;

    // Auto-repair cosmetic stress cracks cleanly on `done`
    if (state === "done" && (this._cosmeticStressActive || this._cosmeticStressCount > 0)) {
      this._clearCosmeticStressCracks(true);
      this._lastStressState = state;
      return;
    }

    const isError = state === "error";
    const isHighOverheat = overheat >= 2 && (state === "thinking" || state === "working");
    const MAX_COSMETIC_STRESS_STAGES = 6;

    if ((isError || isHighOverheat) && this._cosmeticStressCount < MAX_COSMETIC_STRESS_STAGES) {
      const rate = isError ? 1.0 : 0.55;
      this._stressTimer += safeDt * rate;
      const threshold = this._cosmeticStressCount === 0 ? 1.8 : 3.5;
      if (this._stressTimer >= threshold) {
        this._stressTimer = 0;
        this._stampCosmeticStressCrack(this._cosmeticStressCount);
        this._cosmeticStressCount++;
        this.onStateChange(this.getSnapshot());
      }
    } else if (!isError && !isHighOverheat) {
      this._stressTimer = Math.max(0, this._stressTimer - safeDt * 0.5);
    }

    // Cool thermal alpha glow on cosmetic stress cracks when main destruction update() isn't running
    if (!this.enabled && this._cosmeticStressActive && this._surfaces.size > 0) {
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
    }

    this._lastStressState = state;
  }

  setTool(toolId) {
    if (!getDestructionTool(toolId)) return;
    this.tool = toolId;
    this._dragLast = null;
    this.onStateChange(this.getSnapshot());
  }

  setAutoGuard(on) {
    this.autoGuard = Boolean(on);
    if (!this.autoGuard) {
      this.threat.armLGuard = "none";
      this.threat.armRGuard = "none";
      this._preemptiveHoldTimer = 0;
      this._blindReaction.pending = false;
      this._blindReaction.active = false;
      this._blindReaction.holdTimer = 0;
    }
    this.onStateChange(this.getSnapshot());
  }

  hasAnyDamage() {
    return (
      this._surfaces.size > 0 ||
      this.faults.totalHits > 0 ||
      this.debris.hasAnySevered() ||
      this.ordnance.hasActiveOrdnance()
    );
  }

  getSeveredDebris() {
    return this.enabled ? this.debris.getRenderList() : null;
  }

  getOrdnanceVisuals() {
    return this.enabled ? this.ordnance.getVisuals() : null;
  }

  hasWorkingVision() {
    if (this.faults.coreOffline) return false;
    return !this.faults.opticLBroken || !this.faults.opticRBroken;
  }

  getHitstopActive() {
    return this._hitstopTimer > 0.001;
  }

  getSnapshot() {
    return {
      enabled: this.enabled,
      supported: this.isSupported(),
      tool: this.tool,
      autoGuard: this.autoGuard,
      errorStressCracks: this.errorStressCracks,
      cosmeticStressCount: this._cosmeticStressCount,
      hasDamage: this.hasAnyDamage(),
      totalHits: this.faults.totalHits,
      totalBreaches: this.faults.totalBreaches,
      internalHits: this.faults.internalHits,
      armLDisabled: this.faults.armLDisabled,
      armRDisabled: this.faults.armRDisabled,
      opticLBroken: this.faults.opticLBroken,
      opticRBroken: this.faults.opticRBroken,
      blind: this.faults.blind,
      coreOffline: this.faults.coreOffline,
      oilLeakActive: this.faults.oilLeakActive,
      shortCircuitActive: Boolean(this.status?.flags?.anyShorted),
      fireActive: Boolean(this.status?.flags?.anyFire),
      statusEffects: this.status ? this.status.getSnapshot() : {},
      severedParts: this.debris ? this.debris.getSnapshot() : [],
      activeOrdnance: this.ordnance ? this.ordnance.items.length : 0,
      selfAidAction: this.selfAid?.action || "none",
      zones: { ...this.zones },
      components: {
        optic_l: this.components.optic_l.hp,
        optic_r: this.components.optic_r.hp,
        jaw_servo: this.components.jaw_servo.hp,
        power_core: this.components.power_core.hp,
        fuel_tank: this.components.fuel_tank.hp,
        fuel: this.components.fuel_tank.fuel,
        arm_l_actuator: this.components.arm_l_actuator.hp,
        arm_r_actuator: this.components.arm_r_actuator.hp,
      },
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
    this.components = this._createFreshComponents();
    this.status.clear();
    this.debris.clear();
    this.ordnance.clear();
    this._severIntegrity = this._createFreshSeverIntegrity();
    this.selfAid = this._createFreshSelfAid();
    this.faults = this._createFreshFaults();
    this._cosmeticStressActive = false;
    this._cosmeticStressCount = 0;
    this._stressTimer = 0;
    // Restore any hidden severed layer opacities immediately
    if (this.engine?.layerMap) {
      for (const pid of SEVERABLE_PART_IDS) {
        const layer = this.engine.layerMap.get(pid);
        if (layer?.pose) layer.pose.opacity = 1.0;
      }
    }
    this._breachSites.length = 0;
    this._armStamps.left.length = 0;
    this._armStamps.right.length = 0;
    this._dragLast = null;
    this._hitstopTimer = 0;
    this._hitstopCooldown = 0;
    this._toolSfxCooldowns.clear();
    this._resetThreat();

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
    if (!this.enabled && !this._cosmeticStressActive) return null;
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
    if (!layer) return null;

    const tr = layer.texRect || [0, 0, this.engine.canvasWidth, this.engine.canvasHeight];
    const w = clamp(Math.round(tr[2] / MASK_SCALE), 64, 512);
    const h = clamp(Math.round(tr[3] / MASK_SCALE), 64, 512);
    const data = new Uint8Array(w * h * 4);

    let tex = null;
    if (gl) {
      tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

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

    const tilt = hash2(seed, lx * 0.013, ly * 0.017) * Math.PI * 2;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const aspect = 0.78 + hash2(seed + 5.1, ly * 0.011, lx * 0.019) * 0.44;
    const invAspect = 1.0 / aspect;
    const jagAmp = spec.jaggedness ?? 0.46;
    const noiseFreq = 2.1 / Math.max(4.0, breachR || internalR || 8.0);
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
            if (bByte > data[idx]) data[idx] = bByte;
          }
        }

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
      if (this.status) {
        this.status.syncArmPose(layerId, bone, unprojectArmSleeveToPoint);
      }
      if (this.ordnance) {
        this.ordnance.syncArmPose(layerId, bone, unprojectArmSleeveToPoint);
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
      return {
        layerId: hit.layerId,
        lx: hit.x,
        ly: hit.y,
        zone: hit.zone,
        directOpticHit: false,
        opticSide: null,
      };
    }
    if (EYE_TO_HEAD_LAYERS.has(hit.layerId)) {
      const headLayer = this.engine?.layerMap?.get("head_base");
      if (headLayer) {
        const worldPt = this.engine.transformLayerPoint(hit.layerId, hit.x, hit.y);
        const inv = this.engine._getInvWorldMat(headLayer);
        const isDirectL = EYE_LEFT_DIRECT_LAYERS.has(hit.layerId);
        const isDirectR = EYE_RIGHT_DIRECT_LAYERS.has(hit.layerId);
        const opticSide =
          isDirectL || hit.layerId === "brow_l"
            ? "left"
            : isDirectR || hit.layerId === "brow_r"
            ? "right"
            : null;
        return {
          layerId: "head_base",
          lx: inv[0] * worldPt.x + inv[3] * worldPt.y + inv[6],
          ly: inv[1] * worldPt.x + inv[4] * worldPt.y + inv[7],
          zone: "head",
          directOpticHit: isDirectL || isDirectR,
          opticSide,
        };
      }
    }
    return null;
  }

  _zoneKeyFor(layerId, zone) {
    if (
      layerId === "head_base" ||
      layerId === "brow_l" ||
      layerId === "brow_r" ||
      layerId === "jaw_lower" ||
      layerId === "neck_collar"
    ) {
      return "head";
    }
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

  _registerBreachSite(layerId, lx, ly, kind = "armor") {
    for (let i = 0; i < this._breachSites.length; i++) {
      const b = this._breachSites[i];
      if (b.layerId === layerId && Math.hypot(b.lx - lx, b.ly - ly) < 72) {
        b.intensity = Math.min(1.6, b.intensity + 0.35);
        if (kind !== "armor") b.kind = kind;
        return b;
      }
    }
    if (this._breachSites.length >= MAX_BREACH_SITES) {
      // Preserve active fuel-tank or power-core emitters over generic armor breaches
      const evictIdx = this._breachSites.findIndex((s) => s.kind === "armor");
      this._breachSites.splice(evictIdx >= 0 ? evictIdx : 0, 1);
    }
    const site = {
      layerId,
      lx,
      ly,
      kind, // "armor" | "fuel_tank" | "power_core" | "optic" | "hydraulic"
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
    return site;
  }

  _isArmPhysicallyGuarding(side) {
    const ps = this.status?.flags;
    const armShorted = side === "left" ? Boolean(ps?.armLShorted) : Boolean(ps?.armRShorted);
    const coreTorsoShort = Boolean(ps?.torsoShorted && this.components.power_core.hp < 0.72);
    if (!this.autoGuard || this.faults.coreOffline || armShorted || coreTorsoShort) {
      return false;
    }
    if (side === "left" && (this.faults.armLDisabled || this.faults.armLSevered)) return false;
    if (side === "right" && (this.faults.armRDisabled || this.faults.armRSevered)) return false;
    const p = this._armPursuit[side];
    return this._armPoses[side] !== "normal" || (p && p.engage >= 0.38);
  }

  /**
   * Update active weapon hover position for real-time physical arm pursuit.
   * When both eyes are broken (blind) or power core is offline, hovering does NOT trigger preemptive guard.
   */
  updateThreatPointer(canvasX, canvasY, active) {
    const t = this.threat;
    if (!this.enabled || !active) {
      t.active = false;
      t.visionActive = false;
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
    t.height = t.normY < 0.275 ? "high" : t.normY < 0.435 ? "middle" : "low";

    // Only working optics can see the approaching cursor!
    const inThreatZone = t.normX >= 0.06 && t.normX <= 0.94 && t.normY >= 0.02 && t.normY <= 0.68;
    const canSee = this.hasWorkingVision();
    t.visionActive = canSee && inThreatZone;
    if (t.visionActive && this.autoGuard) {
      this._preemptiveHoldTimer = PREEMPTIVE_HOLD_SEC;
      this._lastSeenThreatX = canvasX;
      this._lastSeenThreatY = canvasY;
    }
  }

  /**
   * Solve distortion-free rigid arm rotation pivoted around the exact collarbone-pauldron seam
   * (`collarAnchor`) expressed as `(rot, compTx, compTy)` around `layer.pivotPx`.
   * Result: 0.00px collarbone detachment, 0% rubber distortion, and exact `worldMat` hit-testing.
   */
  _solveArmRigidGuard(side, poseName, aimX, aimY) {
    const sideCalib = this._guardCalib[side];
    if (!sideCalib) return { rot: 0, tx: 0, ty: 0 };
    const cfg = sideCalib[poseName] || sideCalib.normal;
    const [px, py] = sideCalib.pivot;
    const [ax, ay] = sideCalib.collarAnchor;
    const [sx, sy] = cfg.shield;

    const baseAng = Math.atan2(sy - ay, sx - ax);
    const targetAng = Math.atan2(aimY - ay, aimX - ax);
    const rot = clamp(wrapAngle(targetAng - baseAng), cfg.rotRange[0], cfg.rotRange[1]);

    // Exact rigid pivot compensation so the collarbone seam (ax, ay) stays pinned at 0.00px!
    const dx = px - ax;
    const dy = py - ay;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const tx = dx * c - dy * s - dx;
    const ty = dx * s + dy * c - dy;
    return { rot, tx, ty };
  }

  _chooseGuardPoseForY(currentPose, aimY, H) {
    const hiCut = H * 0.278; // ~650px on 2336
    const loCut = H * 0.428; // ~1000px on 2336
    const hyst = H * 0.020;  // ~46px hysteresis prevents flicker
    if (currentPose === "guard_high") {
      if (aimY > hiCut + hyst) return aimY > loCut + hyst ? "guard_low" : "guard_middle";
      return "guard_high";
    }
    if (currentPose === "guard_middle") {
      if (aimY < hiCut - hyst) return "guard_high";
      if (aimY > loCut + hyst) return "guard_low";
      return "guard_middle";
    }
    if (currentPose === "guard_low") {
      if (aimY < loCut - hyst) return aimY < hiCut - hyst ? "guard_high" : "guard_middle";
      return "guard_low";
    }
    return aimY < hiCut ? "guard_high" : aimY < loCut ? "guard_middle" : "guard_low";
  }

  _canPlayToolSfx(sfxKey, cooldownSec) {
    if (!sfxKey) return false;
    const rem = this._toolSfxCooldowns.get(sfxKey) || 0;
    if (rem > 0) return false;
    if (cooldownSec > 0) this._toolSfxCooldowns.set(sfxKey, cooldownSec);
    return true;
  }

  _damageOptic(side, amount, headLx, headLy, worldPt) {
    const compKey = side === "left" ? "optic_l" : "optic_r";
    const comp = this.components[compKey];
    if (!comp || amount <= 0) return { newlyBroken: false, newlyBlind: false };
    const wasBroken = comp.broken;
    const wasBlind = this.faults.blind;
    comp.hp = clamp(comp.hp - amount, 0, 1);
    if (comp.hp <= 0.001) {
      comp.hp = 0;
      comp.broken = true;
    }

    this.faults.opticL = this.components.optic_l.hp;
    this.faults.opticR = this.components.optic_r.hp;
    this.faults.opticLBroken = this.components.optic_l.broken || this.faults.coreOffline;
    this.faults.opticRBroken = this.components.optic_r.broken || this.faults.coreOffline;
    this.faults.opticLFlicker = this.faults.opticLBroken ? 0 : clamp(1.0 - this.components.optic_l.hp, 0, 1);
    this.faults.opticRFlicker = this.faults.opticRBroken ? 0 : clamp(1.0 - this.components.optic_r.hp, 0, 1);
    this.faults.opticFlicker = Math.max(this.faults.opticLFlicker, this.faults.opticRFlicker);
    this.faults.opticGlitchTimer = Math.max(this.faults.opticGlitchTimer, 1.2);
    this.faults.blind = this.faults.opticLBroken && this.faults.opticRBroken;

    const newlyBroken = !wasBroken && comp.broken;
    const newlyBlind = !wasBlind && this.faults.blind;
    if (newlyBroken) {
      this.faults.shortCircuitLevel = clamp(this.faults.shortCircuitLevel + 0.22, 0, 1);
      const rect = this._componentRects[compKey];
      const ex = rect ? (rect[0] + rect[2]) * 0.5 : headLx;
      const ey = rect ? (rect[1] + rect[3]) * 0.5 : headLy;
      this._registerBreachSite("head_base", ex, ey, "optic");
      if (worldPt && this.engine?.vfx?.spawnDamageImpact) {
        this.engine.vfx.spawnDamageImpact(worldPt.x, worldPt.y, {
          tool: "shock",
          guarded: false,
          didBreach: true,
          isInternalHit: true,
          dirX: side === "left" ? 1 : -1,
        });
      }
      this.onSfx("dmg_fault", {});
    }
    if (newlyBlind) {
      // Lost all vision: immediately cancel preemptive cursor guard!
      this._preemptiveHoldTimer = 0;
      this.threat.visionActive = false;
    }
    return { newlyBroken, newlyBlind };
  }

  /**
   * Unified single damage entry point (MDS §4.4 `applyDamage` paradigm) shared by both
   * discrete impact weapons (`hammer`, `railgun`, `shock`) and continuous drag beams (`laser`).
   * NEVER fakes guard redirects: whichever layer `hitTestPoint()` actually struck takes the damage.
   */
  _applyToolDamageAt(hit, rig, opts = {}) {
    if (!this.enabled || !hit) return null;
    const toolId = opts.tool || this.tool;
    const toolDef = getDestructionTool(toolId);
    if (!toolDef) return null;
    const dmgType = getDamageType(toolDef.damageType);

    const target = this._resolveTargetLayer(hit);
    if (!target || this.debris.isSevered(target.layerId)) return null;

    // Physical guard detection: ONLY true when the attack ACTUALLY hit a raised guarding arm's pixels!
    let guarded = false;
    let guardSide = null;
    if (toolDef.triggersGuard && (target.layerId === "arm_left" || target.layerId === "arm_right")) {
      const side = target.layerId === "arm_left" ? "left" : "right";
      if (this._isArmPhysicallyGuarding(side)) {
        guarded = true;
        guardSide = side;
        if (side === "left") this.threat.armLGuardFlash = 1.0;
        else this.threat.armRGuardFlash = 1.0;
      }
    }

    const surf = this._ensureSurface(target.layerId);
    if (!surf) return null;

    const prevBreach = this._sampleBreachAt(target.layerId, target.lx, target.ly);
    const prevCrack = this._sampleCrackAt(target.layerId, target.lx, target.ly);
    const isInternalHit = prevBreach >= EXT_BREACH_CAP * 0.72;
    const zoneKey = this._zoneKeyFor(target.layerId, target.zone);
    const isDragStep = Boolean(opts.isDragStep);

    // MDS exterior-before-breach gating (blunt cracks/dents first; pierce/shear breach immediately)
    const shouldBreach =
      isInternalHit ||
      dmgType.allowDirectIntactBreach ||
      prevCrack >= dmgType.breachCrackThreshold ||
      this.zones[zoneKey] < dmgType.breachZoneThreshold ||
      (!guarded && prevCrack >= dmgType.breachCrackThreshold * 0.65);
    const didBreach = shouldBreach && !isInternalHit;

    const baseStamp =
      typeof toolDef.buildStamp === "function"
        ? toolDef.buildStamp({ shouldBreach, isInternalHit, guarded, isDragStep })
        : { ...toolDef.stamp };
    const spec = { ...baseStamp, seed: ++this._stampSeq };

    if (!opts.skipPrimaryStamp) {
      this._stampSurface(surf, target.lx, target.ly, spec);
      this._recordArmSleeveStamp(target.layerId, target.lx, target.ly, spec);
    }

    const worldPt = this.engine.transformLayerPoint(target.layerId, target.lx, target.ly);

    // Cross-layer brow <-> head_base visual continuity:
    // - Direct hits on `brow_l` / `brow_r` also crack/scorch the underlying `head_base` plate and track brow damage.
    // - Heavy blasts on `head_base` near a brow also visibly crack/scorch the overlapping brow plate.
    if (target.layerId === "brow_l" || target.layerId === "brow_r") {
      if (target.layerId === "brow_l") {
        this.faults.browLDamage = clamp(this.faults.browLDamage + (isDragStep ? 0.08 : 0.24), 0, 1);
      } else {
        this.faults.browRDamage = clamp(this.faults.browRDamage + (isDragStep ? 0.08 : 0.24), 0, 1);
      }
      const headLayer = this.engine?.layerMap?.get("head_base");
      if (headLayer) {
        const inv = this.engine._getInvWorldMat(headLayer);
        const hlx = inv[0] * worldPt.x + inv[3] * worldPt.y + inv[6];
        const hly = inv[1] * worldPt.x + inv[4] * worldPt.y + inv[7];
        const headSurf = this._ensureSurface("head_base");
        if (headSurf) {
          this._stampSurface(headSurf, hlx, hly, {
            ...spec,
            breachRadiusPx: (spec.breachRadiusPx || 0) * 0.55,
            crackRadiusPx: (spec.crackRadiusPx || 0) * 0.65,
            scorchRadiusPx: (spec.scorchRadiusPx || 0) * 0.72,
            seed: ++this._stampSeq,
          });
        }
      }
    } else if (target.layerId === "head_base") {
      const splashR = Math.max(spec.breachRadiusPx || 0, (spec.scorchRadiusPx || 0) * 0.65, 28);
      for (const browId of ["brow_l", "brow_r"]) {
        const bLayer = this.engine?.layerMap?.get(browId);
        const bb = bLayer?.def?.bbox;
        if (!bLayer || !bb) continue;
        const inv = this.engine._getInvWorldMat(bLayer);
        const blx = inv[0] * worldPt.x + inv[3] * worldPt.y + inv[6];
        const bly = inv[1] * worldPt.x + inv[4] * worldPt.y + inv[7];
        if (distToRect(blx, bly, bb) <= splashR) {
          const bSurf = this._ensureSurface(browId);
          if (bSurf) {
            this._stampSurface(bSurf, blx, bly, {
              ...spec,
              breachRadiusPx: (spec.breachRadiusPx || 0) * 0.75,
              crackRadiusPx: (spec.crackRadiusPx || 0) * 0.80,
              scorchRadiusPx: (spec.scorchRadiusPx || 0) * 0.85,
              seed: ++this._stampSeq,
            });
          }
          if (browId === "brow_l") {
            this.faults.browLDamage = clamp(this.faults.browLDamage + (isDragStep ? 0.05 : 0.14), 0, 1);
          } else {
            this.faults.browRDamage = clamp(this.faults.browRDamage + (isDragStep ? 0.05 : 0.14), 0, 1);
          }
        }
      }
    }

    const zoneDelta = guarded
      ? toolDef.zoneDamage.guarded
      : isInternalHit
      ? toolDef.zoneDamage.internal
      : toolDef.zoneDamage.normal;
    this.zones[zoneKey] = clamp(this.zones[zoneKey] - zoneDelta, 0, 1);
    this.faults.totalHits++;

    const dirX = opts.dirX ?? (worldPt.x >= (this.engine.canvasWidth || 1752) * 0.5 ? -1 : 1);

    // Evaluate localized internal components (optics, jaw, power core, fuel tank, arm actuators)
    let newlyBrokenOptic = null;
    let newlyBlind = false;
    let newlyDisabledArm = null;
    let newlyCoreOffline = false;
    let newlyOilLeak = false;
    let newlyOilRupture = false;
    let triggeredShortCircuit = false;
    let hitSpecificInternal = false;

    const exposedMult = isInternalHit || didBreach ? 1.0 : dmgType.dentedShockTransfer;
    const compDmg = isInternalHit || didBreach
      ? toolDef.internalDamage.exposed
      : toolDef.internalDamage.shielded * Math.max(0.25, exposedMult);

    // 1) Individual Left / Right Optic Sensors (direct eye hits OR proximity splash from head_base / brow_l / brow_r)
    if (target.layerId === "head_base" || target.layerId === "brow_l" || target.layerId === "brow_r") {
      if (target.directOpticHit && target.opticSide) {
        hitSpecificInternal = true;
        const optAmt = toolDef.internalDamage.opticDirect * dmgType.opticDirectMultiplier;
        const res = this._damageOptic(target.opticSide, optAmt, target.lx, target.ly, worldPt);
        if (res.newlyBroken) newlyBrokenOptic = target.opticSide;
        if (res.newlyBlind) newlyBlind = true;
      } else {
        // Proximity splash onto left/right eye sockets on head_base / brow hits
        let refX = target.lx;
        let refY = target.ly;
        if (target.layerId !== "head_base") {
          const headLayer = this.engine?.layerMap?.get("head_base");
          if (headLayer) {
            const inv = this.engine._getInvWorldMat(headLayer);
            refX = inv[0] * worldPt.x + inv[3] * worldPt.y + inv[6];
            refY = inv[1] * worldPt.x + inv[4] * worldPt.y + inv[7];
          }
        }
        const splashR = dmgType.opticSplashRadiusPx;
        for (const side of ["left", "right"]) {
          const rect = this._componentRects[side === "left" ? "optic_l" : "optic_r"];
          const d = distToRect(refX, refY, rect);
          if (d <= splashR) {
            const prox = 1.0 - d / Math.max(1, splashR);
            const optAmt =
              (isInternalHit || didBreach || toolDef.damageType === "shock" || toolDef.damageType === "pierce"
                ? toolDef.internalDamage.opticDirect * 0.72
                : toolDef.internalDamage.opticDirect * 0.32) *
              (0.45 + 0.55 * prox);
            const res = this._damageOptic(side, optAmt, refX, refY, worldPt);
            if (res.newlyBroken) newlyBrokenOptic = side;
            if (res.newlyBlind) newlyBlind = true;
          }
        }
      }
    }

    // 2) Jaw Servo (requires sustained exposed hits)
    if (
      target.layerId === "jaw_lower" ||
      (target.layerId === "head_base" && pointInRectPad(target.lx, target.ly, this._componentRects.jaw_servo, 14))
    ) {
      if (isInternalHit || didBreach || toolDef.damageType === "shock") {
        const jaw = this.components.jaw_servo;
        const jawAmt = isInternalHit ? compDmg * 1.05 : didBreach ? compDmg * 0.35 : compDmg * 0.25;
        jaw.hp = clamp(jaw.hp - jawAmt, 0, 1);
        if (jaw.hp <= 0.15) jaw.broken = true;
        this.faults.jawSlack = clamp(1.0 - jaw.hp, 0, 1);
      }
    }

    // 3) Chest Power Core / Engine (intact exterior armor protects it; requires ~12-15+ exposed internal hits to kill!)
    if (target.layerId === "torso_base" && pointInRectPad(target.lx, target.ly, this._componentRects.power_core, 18)) {
      if (isInternalHit || didBreach || toolDef.damageType === "shock") {
        hitSpecificInternal = isInternalHit;
        const core = this.components.power_core;
        const coreAmt = isInternalHit
          ? compDmg * 0.90
          : didBreach
          ? compDmg * 0.35
          : toolDef.damageType === "shock"
          ? 0.018
          : 0;
        core.hp = clamp(core.hp - coreAmt, 0, 1);
        if (core.hp < 0.72) {
          this.faults.overheatBoost = clamp((1.0 - core.hp) * 2.2, this.faults.overheatBoost, 2.2);
          this.faults.opticGlitchTimer = Math.max(this.faults.opticGlitchTimer, 0.75);
        }
        if (!core.broken && core.hp <= 0.001) {
          core.hp = 0;
          core.broken = true;
          newlyCoreOffline = true;
          this.faults.coreOffline = true;
          this.faults.opticLBroken = true;
          this.faults.opticRBroken = true;
          this.faults.blind = true;
          this.faults.armLDisabled = true;
          this.faults.armRDisabled = true;
          this.faults.jawSlack = Math.max(this.faults.jawSlack, 0.75);
          this.faults.overheatBoost = 2.0;
          this._preemptiveHoldTimer = 0;
          this._blindReaction.pending = false;
          this._blindReaction.active = false;
          this._registerBreachSite("torso_base", target.lx, target.ly, "power_core");
          this.onSfx("dmg_fault", {});
        } else if (didBreach || isInternalHit) {
          this._registerBreachSite("torso_base", target.lx, target.ly, "power_core");
        }
      }
    }

    // 4) Belly Fuel / Oil Tank (protected by exterior abs armor; ~4-5 exposed hits to leak, ~10-12 exposed hits to rupture)
    if (target.layerId === "torso_base" && pointInRectPad(target.lx, target.ly, this._componentRects.fuel_tank, 18)) {
      if (isInternalHit || didBreach) {
        hitSpecificInternal = isInternalHit;
        const tank = this.components.fuel_tank;
        const tankAmt = isInternalHit ? compDmg * 1.05 : compDmg * 0.35;
        tank.hp = clamp(tank.hp - tankAmt, 0, 1);
        if (!tank.leaking && tank.hp <= 0.68 && tank.fuel > 0.01) {
          tank.leaking = true;
          newlyOilLeak = true;
          this.faults.oilLeakActive = true;
          this._registerBreachSite("torso_base", target.lx, target.ly, "fuel_tank");
          this.status.applyEffect("oil_leak", "torso_base", {
            lx: target.lx,
            ly: target.ly,
            intensity: 1.0,
            isFuelTank: true,
          });
        }
        if (!tank.ruptured && tank.hp <= 0.001) {
          tank.hp = 0;
          tank.broken = true;
          tank.ruptured = true;
          newlyOilRupture = true;
          this._registerBreachSite("torso_base", target.lx, target.ly, "fuel_tank");
          this.status.applyEffect("oil_leak", "torso_base", {
            lx: target.lx,
            ly: target.ly,
            intensity: 1.4,
            isFuelTank: true,
          });
          if (tank.fuel > 0.05 && this.engine?.vfx?.spawnOilRupture) {
            this.engine.vfx.spawnOilRupture(worldPt.x, worldPt.y);
          }
          tank.fuel = Math.max(0, tank.fuel - 0.24);
          this.faults.fuelLevel = tank.fuel;
          this.onSfx("dmg_breach", {});
        }
      }
    }

    // 5) Independent Left / Right Arm Actuators (heavy armored shield: requires visible breaches & sustained internal trauma!)
    if (target.layerId === "arm_left" || target.layerId === "arm_right") {
      const isLeft = target.layerId === "arm_left";
      const act = isLeft ? this.components.arm_l_actuator : this.components.arm_r_actuator;
      const armZone = isLeft ? "arm_left" : "arm_right";
      // Intact outer gauntlet armor shields hydraulic actuators; serious actuator damage requires exposed internal hits!
      const actAmt = isInternalHit
        ? compDmg * 1.15
        : didBreach
        ? compDmg * 0.35
        : toolDef.damageType === "shock"
        ? 0.035
        : 0.010;
      act.hp = clamp(act.hp - actAmt, 0, 1);
      const breachTotal = surf.breachCount + (didBreach ? 1 : 0);
      const shouldDisable = act.hp <= 0.04 || (this.zones[armZone] <= 0.10 && breachTotal >= 3);
      if (isLeft) {
        this.faults.armLDamageFactor = clamp(1.0 - act.hp, 0, 1);
        if (!this.faults.armLDisabled && shouldDisable) {
          act.broken = true;
          this.faults.armLDisabled = true;
          this.threat.armLGuard = "none";
          newlyDisabledArm = "left";
        }
      } else {
        this.faults.armRDamageFactor = clamp(1.0 - act.hp, 0, 1);
        if (!this.faults.armRDisabled && shouldDisable) {
          act.broken = true;
          this.faults.armRDisabled = true;
          this.threat.armRGuard = "none";
          newlyDisabledArm = "right";
        }
      }
    }

    // 6) Generic breach registration (localized emitter type: hydraulic oil only on limb breaches, sparks/smoke elsewhere)
    if (didBreach) {
      surf.breachCount++;
      this.faults.totalBreaches++;
      const isHydraulicLimb =
        target.layerId === "arm_left" || target.layerId === "arm_right" || target.layerId === "legs_base";
      const defaultKind = isHydraulicLimb ? "hydraulic" : "armor";
      this._registerBreachSite(target.layerId, target.lx, target.ly, defaultKind);
      if (isHydraulicLimb) {
        this.status.applyEffect("oil_leak", target.layerId, {
          lx: target.lx,
          ly: target.ly,
          intensity: 0.55,
          isFuelTank: false,
        });
      }
    }
    if (isInternalHit || hitSpecificInternal) {
      this.faults.internalHits++;
    }

    let newlyIgnitedFire = false;
    let newlySeveredPart = null;
    if (SEVERABLE_PARTS[target.layerId]) {
      newlySeveredPart = this._evaluatePartSeverance(target, toolDef, dmgType, {
        didBreach,
        isInternalHit,
        isDetonation: Boolean(opts.isDetonation),
        isDragStep,
        dirX,
        rig,
      });
    }

    // 7) MDS Per-Part Status Effects (`short_circuit`, `fire`, `oil_leak` — independently tracked per struck part!)
    const statusPartId = target.layerId;
    if (newlySeveredPart) {
      // Severed limb leaves status effects behind on its socket instead of ghost-burning in midair
    } else {
    const isElectronicHit =
      toolDef.damageType === "shock" ||
      ((isInternalHit || hitSpecificInternal) &&
        (statusPartId === "torso_base" ||
          statusPartId === "head_base" ||
          statusPartId === "brow_l" ||
          statusPartId === "brow_r" ||
          statusPartId === "jaw_lower" ||
          statusPartId === "arm_left" ||
          statusPartId === "arm_right" ||
          statusPartId === "legs_base" ||
          statusPartId === "tail_back"));
    if (isElectronicHit && !this.faults.coreOffline) {
      const scAdd =
        toolDef.damageType === "shock"
          ? isInternalHit ? 0.34 : 0.22
          : dmgType.shortCircuitWeight * 0.20;
      this.faults.shortCircuitLevel = clamp(this.faults.shortCircuitLevel + scAdd, 0, 1);
      if (toolDef.damageType === "shock") {
        this.faults.shockTimer = Math.max(this.faults.shockTimer, isDragStep ? 0.28 : 0.48);
        if (statusPartId === "head_base" || statusPartId === "brow_l" || statusPartId === "brow_r") {
          this.faults.opticGlitchTimer = Math.max(this.faults.opticGlitchTimer, 0.72);
        }
        const hadShort = this.status.hasEffect(statusPartId, "short_circuit");
        const inst = this.status.applyEffect("short_circuit", statusPartId, {
          lx: target.lx,
          ly: target.ly,
          intensity: isInternalHit ? 1.15 : 0.85,
          immediateStun: !isDragStep && (isInternalHit || !hadShort),
          stunDuration: isInternalHit ? 0.55 : 0.42,
        });
        if (inst && !hadShort) triggeredShortCircuit = true;
      } else if (isInternalHit) {
        const hadShort = this.status.hasEffect(statusPartId, "short_circuit");
        if (!hadShort && dmgType.shortCircuitWeight >= 0.24) {
          this.status.applyEffect("short_circuit", statusPartId, {
            lx: target.lx,
            ly: target.ly,
            intensity: 0.75,
            immediateStun: false,
          });
          triggeredShortCircuit = true;
        }
      }
    }

    // Per-part thermal heat buildup & oil-leak fire ignition (laser / railgun / shock)
    if (toolDef.heatAdd > 0 || toolDef.ignitesOil) {
      const hasOilHere = this.status.hasEffect(statusPartId, "oil_leak");
      const nearFuelFire =
        statusPartId === "torso_base" &&
        this.components.fuel_tank.leaking &&
        pointInRectPad(target.lx, target.ly, this._componentRects.fuel_tank, 48);
      if (!newlyOilLeak && toolDef.ignitesOil && (hasOilHere || nearFuelFire) && !this.status.hasEffect(statusPartId, "fire")) {
        this.status.applyEffect("fire", statusPartId, {
          lx: target.lx,
          ly: target.ly,
          intensity: nearFuelFire ? 1.25 : 1.0,
          reason: toolDef.id,
        });
        newlyIgnitedFire = true;
      } else if (toolDef.heatAdd > 0) {
        const heatMult = isInternalHit || didBreach ? 1.35 : 0.85;
        const ignited = this.status.addPartHeat(statusPartId, toolDef.heatAdd * heatMult, {
          lx: target.lx,
          ly: target.ly,
        });
        if (ignited) newlyIgnitedFire = true;
      }
    }
    } // end if (!newlySeveredPart)

    // 8) Blindness Delayed Post-Hit Reactive Guard (MDS `reflex-guard.ts` fallback)
    if (this.autoGuard && !this.hasWorkingVision() && !this.faults.coreOffline) {
      if (guarded) {
        // Already physically blocking this struck spot while blind -> keep holding guard here!
        this._blindReaction.active = true;
        this._blindReaction.pending = false;
        this._blindReaction.holdTimer = BLIND_GUARD_HOLD_SEC;
      } else {
        // Unguarded strike while blind -> short latency, THEN belatedly raise arm(s) toward the struck spot!
        this._blindReaction.x = worldPt.x;
        this._blindReaction.y = worldPt.y;
        this._blindReaction.holdTimer = BLIND_GUARD_HOLD_SEC;
        if (!this._blindReaction.active) {
          this._blindReaction.pending = true;
          this._blindReaction.delayTimer = BLIND_REACTION_LATENCY_SEC;
        } else {
          // Shift belatedly from old guard spot to newly struck spot after reaction beat
          this._blindReaction.pending = true;
          this._blindReaction.delayTimer = BLIND_REACTION_LATENCY_SEC;
        }
      }
    }

    // 9) Hitstop (rate-limited so rapid repeated attacks stay punchy without ever stuttering/lagging)
    const hitstopSec = isDragStep
      ? 0
      : guarded
      ? toolDef.hitstopSec.guarded
      : didBreach || isInternalHit
      ? toolDef.hitstopSec.breach
      : toolDef.hitstopSec.normal;
    if (hitstopSec > 0 && this._hitstopCooldown <= 0 && hitstopSec > this._hitstopTimer) {
      this._hitstopTimer = hitstopSec;
      this._hitstopCooldown = 0.18;
    }

    // 10) Emit weapon visual cue + impact particles
    const vfx = this.engine?.vfx;
    if (vfx) {
      if (typeof vfx.spawnWeaponCue === "function") {
        vfx.spawnWeaponCue(worldPt.x, worldPt.y, {
          tool: toolDef.vfxStyle,
          guarded,
          didBreach,
          isInternalHit,
          dirX,
          fromX: opts.beamFromX,
          fromY: opts.beamFromY,
        });
      }
      if (typeof vfx.spawnDamageImpact === "function") {
        vfx.spawnDamageImpact(worldPt.x, worldPt.y, {
          tool: toolDef.vfxStyle,
          guarded,
          didBreach,
          isInternalHit,
          dirX,
        });
      }
    }

    // 11) Layered procedural SFX
    if (guarded) {
      if (this._canPlayToolSfx("dmg_guard", isDragStep ? 0.13 : 0)) {
        this.onSfx("dmg_guard", {});
      }
    } else if (this._canPlayToolSfx(toolDef.sfxKey, toolDef.sfxCooldownSec)) {
      this.onSfx(toolDef.sfxKey, { breach: didBreach });
    }
    if (didBreach && !guarded && !isDragStep) {
      this.onSfx("dmg_breach", {});
    } else if ((isInternalHit || newlyDisabledArm) && !isDragStep) {
      this.onSfx("dmg_fault", {});
    }

    // 12) Physical recoil & tactile expression in rig.js
    if (rig && typeof rig.handleDamageImpact === "function") {
      rig.handleDamageImpact({
        zone: zoneKey,
        layerId: target.layerId,
        tool: toolDef.id,
        guarded,
        guardSide,
        didBreach,
        isInternalHit,
        newlyDisabledArm,
        newlyBlind,
        newlyCoreOffline,
        blind: this.faults.blind,
        worldX: worldPt.x,
        worldY: worldPt.y,
        fracX: hit.fracX ?? 0.5,
        fracY: hit.fracY ?? 0.5,
        continuous: isDragStep,
      });
    }

    // 13) Concise diegetic status bubble on key mechanical milestones (rate-limited)
    if (this._bubbleCooldown <= 0) {
      if (newlyCoreOffline) {
        this.onBubble("core_offline");
        this._bubbleCooldown = 5.0;
      } else if (newlySeveredPart) {
        this.onBubble("limb_severed");
        this._bubbleCooldown = 4.5;
      } else if (newlyBlind) {
        this.onBubble("optics_blind");
        this._bubbleCooldown = 4.6;
      } else if (newlyBrokenOptic) {
        this.onBubble(newlyBrokenOptic === "left" ? "optic_left_fail" : "optic_right_fail");
        this._bubbleCooldown = 3.8;
      } else if (newlyDisabledArm) {
        this.onBubble(newlyDisabledArm === "left" ? "arm_left_fail" : "arm_right_fail");
        this._bubbleCooldown = 4.2;
      } else if (newlyOilRupture) {
        this.onBubble("fuel_rupture");
        this._bubbleCooldown = 4.4;
      } else if (newlyOilLeak) {
        this.onBubble("oil_leak");
        this._bubbleCooldown = 4.2;
      } else if (newlyIgnitedFire) {
        this.onBubble("part_fire");
        this._bubbleCooldown = 4.2;
      } else if (triggeredShortCircuit) {
        this.onBubble("short_circuit");
        this._bubbleCooldown = 4.0;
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
    return {
      guarded,
      guardSide,
      didBreach,
      isInternalHit,
      newlyDisabledArm,
      newlyBrokenOptic,
      newlyBlind,
      newlyCoreOffline,
      newlyOilLeak,
      newlyOilRupture,
      newlyIgnitedFire,
      newlySeveredPart,
      triggeredShortCircuit,
      layerId: target.layerId,
      zone: zoneKey,
    };
  }

  _evaluatePartSeverance(target, toolDef, dmgType, ctx) {
    const partId = target.layerId;
    const cfg = SEVERABLE_PARTS[partId];
    if (!cfg || this.debris.isSevered(partId)) return null;

    const sevMult = dmgType.severMultiplier || 0;
    if (sevMult <= 0.01) return null;

    const { didBreach, isInternalHit, isDetonation, isDragStep, dirX, rig } = ctx;
    // Never sever intact exterior steel on casual early hits — require breach, internal exposure, cutting beam, or explosion
    if (!isInternalHit && !didBreach && !isDetonation && toolDef.damageType !== "shear") {
      return null;
    }

    let delta = 0;
    if (isDetonation) {
      // Sticky bomb detonation heavily fractures joints (1 direct bomb severs fin or already-weakened limb)
      delta = (partId === "dorsal_fin" ? 1.05 : isInternalHit ? 0.68 : 0.44) * sevMult * 0.5;
    } else if (toolDef.damageType === "shear") {
      // Continuous laser cutting slices cleanly across peripheral joints (~12-16 drag steps for an arm)
      delta = (isDragStep ? 0.055 : 0.085) * sevMult * (isInternalHit ? 1.35 : 0.95);
    } else if (isInternalHit) {
      delta = (toolDef.damageType === "pierce" ? 0.22 : 0.16) * sevMult;
    } else if (didBreach) {
      delta = 0.065 * sevMult;
    }

    const scale = Math.max(0.4, cfg.integrityScale || 1.0);
    this._severIntegrity[partId] = clamp((this._severIntegrity[partId] ?? 1.0) - delta / scale, 0, 1);

    let ready = this._severIntegrity[partId] <= 0.001;
    // Extra safety gate for armored arms: require actuator critically damaged OR sustained deep cut
    if (cfg.requireLowActuator && !isDetonation && toolDef.damageType !== "shear") {
      const act = cfg.side === "left" ? this.components.arm_l_actuator : this.components.arm_r_actuator;
      if (act && act.hp > 0.18) {
        this._severIntegrity[partId] = Math.max(this._severIntegrity[partId], 0.14);
        ready = false;
      }
    }
    if (partId === "jaw_lower" && !isDetonation && this.components.jaw_servo.hp > 0.22) {
      this._severIntegrity[partId] = Math.max(this._severIntegrity[partId], 0.15);
      ready = false;
    }

    if (!ready) return null;
    return this._severPart(partId, dirX, rig);
  }

  _severPart(partId, dirX = 1, rig = null) {
    const cfg = SEVERABLE_PARTS[partId];
    if (!cfg || this.debris.isSevered(partId)) return null;

    this.debris.spawnSeveredPart(partId, this.engine, { dirX });
    this.faults.severedParts[partId] = true;

    if (partId === "arm_left") {
      this.faults.armLSevered = true;
      this.faults.armLDisabled = true;
      this.faults.armLDamageFactor = 1.0;
      this.components.arm_l_actuator.hp = 0;
      this.components.arm_l_actuator.broken = true;
      this.threat.armLGuard = "none";
      this.threat.armLGuardAmt = 0;
    } else if (partId === "arm_right") {
      this.faults.armRSevered = true;
      this.faults.armRDisabled = true;
      this.faults.armRDamageFactor = 1.0;
      this.components.arm_r_actuator.hp = 0;
      this.components.arm_r_actuator.broken = true;
      this.threat.armRGuard = "none";
      this.threat.armRGuardAmt = 0;
    } else if (partId === "jaw_lower") {
      this.components.jaw_servo.hp = 0;
      this.components.jaw_servo.broken = true;
      this.faults.jawSlack = 1.0;
    }

    // Clear breach sites, status effects, and attached bombs hosted on the severed limb
    for (let i = this._breachSites.length - 1; i >= 0; i--) {
      if (this._breachSites[i].layerId === partId) {
        this._breachSites.splice(i, 1);
      }
    }
    this.status.removePartEffects(partId);
    this.ordnance.detachForSeveredPart(partId, dirX);

    // Expose seared sparking joint socket on the parent body part!
    const [sx, sy] = cfg.socketLocal;
    const parentSurf = this._ensureSurface(cfg.parentId);
    if (parentSurf) {
      this._stampSurface(parentSurf, sx, sy, {
        breachRadiusPx: partId === "dorsal_fin" ? 24 : 44,
        breachStrength: 1.0,
        internalRadiusPx: partId === "dorsal_fin" ? 28 : 48,
        internalDamageDelta: 0.78,
        crackRadiusPx: 72,
        crackRays: 5,
        crackStrength: 0.92,
        scorchRadiusPx: 82,
        scorchStrength: 0.88,
        heatRadiusPx: 54,
        heatStrength: 0.95,
        heatRing: true,
        jaggedness: 0.52,
        seed: ++this._stampSeq,
      });
    }
    this._registerBreachSite(cfg.parentId, sx, sy, "socket");

    const sockWorld =
      this.engine && typeof this.engine.transformLayerPoint === "function"
        ? this.engine.transformLayerPoint(cfg.parentId, sx, sy)
        : { x: sx, y: sy };
    const vfx = this.engine?.vfx;
    if (vfx) {
      if (typeof vfx.spawnSeveranceBurst === "function") {
        vfx.spawnSeveranceBurst(sockWorld.x, sockWorld.y, cfg.side === "left" ? 1 : cfg.side === "right" ? -1 : dirX);
      } else if (typeof vfx.spawnDamageImpact === "function") {
        vfx.spawnDamageImpact(sockWorld.x, sockWorld.y, {
          tool: "railgun",
          guarded: false,
          didBreach: true,
          isInternalHit: true,
          dirX,
        });
      }
    }
    this.onSfx("dmg_sever", {});
    if (rig && typeof rig.handleDamageImpact === "function") {
      rig.handleDamageImpact({
        zone: cfg.zone,
        layerId: cfg.parentId,
        tool: "railgun",
        guarded: false,
        didBreach: true,
        isInternalHit: true,
        worldX: sockWorld.x,
        worldY: sockWorld.y,
        fracX: 0.5,
        fracY: 0.5,
        continuous: false,
      });
    }
    return partId;
  }

  _detonateStickyBomb(item, rig = null) {
    if (!item || !this.enabled) return null;
    const vfx = this.engine?.vfx;
    if (vfx && typeof vfx.spawnExplosion === "function") {
      vfx.spawnExplosion(item.x, item.y);
    } else if (vfx && typeof vfx.spawnDamageImpact === "function") {
      vfx.spawnDamageImpact(item.x, item.y, { tool: "railgun", didBreach: true, isInternalHit: true });
    }

    const syntheticHit = {
      layerId: item.partId,
      zone: item.zone,
      x: item.lx,
      y: item.ly,
      fracX: item.fracX ?? 0.5,
      fracY: item.fracY ?? 0.5,
    };
    const res = this._applyToolDamageAt(syntheticHit, rig, {
      tool: "sticky_bomb",
      isDetonation: true,
      isDragStep: false,
    });

    // Radial blast splash onto adjacent non-severed parts (scorch + heat)
    const neighbors = PART_ADJACENCY[item.partId] || [];
    for (let i = 0; i < neighbors.length; i++) {
      const nid = neighbors[i];
      if (this.debris.isSevered(nid)) continue;
      const nLayer = this.engine?.layerMap?.get(nid);
      if (!nLayer) continue;
      const inv = this.engine._getInvWorldMat ? this.engine._getInvWorldMat(nLayer) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const nlx = inv[0] * item.x + inv[3] * item.y + inv[6];
      const nly = inv[1] * item.x + inv[4] * item.y + inv[7];
      const bb = nLayer.activeBbox || nLayer.def?.bbox;
      if (bb && distToRect(nlx, nly, bb) <= 180) {
        const nSurf = this._ensureSurface(nid);
        if (nSurf) {
          this._stampSurface(nSurf, nlx, nly, {
            breachRadiusPx: 0,
            crackRadiusPx: 68,
            crackRays: 4,
            crackStrength: 0.62,
            scorchRadiusPx: 112,
            scorchStrength: 0.65,
            heatRadiusPx: 52,
            heatStrength: 0.68,
            heatRing: false,
            seed: ++this._stampSeq,
          });
        }
        this.status.addPartHeat(nid, 28, { lx: nlx, ly: nly });
      }
    }

    this.onStateChange(this.getSnapshot());
    return res;
  }

  /**
   * Apply a discrete weapon impact (hammer, railgun, shock click, sticky_bomb launch, or custom registered impact tool).
   */
  applyImpact(hit, rig = null, opts = {}) {
    if (!this.enabled || !hit) return null;
    const toolId = opts.tool || this.tool;
    const toolDef = getDestructionTool(toolId);
    if (toolDef && toolDef.isOrdnance && !opts.isDetonation) {
      const item = this.ordnance.launchStickyBomb(this, hit, rig, opts);
      if (!item) return null;
      this.onStateChange(this.getSnapshot());
      return {
        launched: true,
        ordnanceId: item.id,
        tool: toolDef.id,
        layerId: item.partId,
        zone: item.zone,
      };
    }
    return this._applyToolDamageAt(hit, rig, { ...opts, isDragStep: false });
  }

  /**
   * Apply continuous drag stroke (Laser Cutter, Shock drag, or any registered `drag`/`hybrid` tool).
   * Routes through the exact same unified damage, guard, optic, and internal-component pipeline!
   */
  applyDragTool(hit, rig = null, opts = {}) {
    if (!this.enabled || !hit) {
      this._dragLast = null;
      return null;
    }
    const toolId = opts.tool || this.tool;
    const toolDef = getDestructionTool(toolId);
    if (!toolDef || (toolDef.mode !== "drag" && toolDef.mode !== "hybrid")) return null;

    const target = this._resolveTargetLayer(hit);
    if (!target) {
      this._dragLast = null;
      return null;
    }

    const prev = this._dragLast && this._dragLast.layerId === target.layerId ? this._dragLast : null;
    const dist = prev ? Math.hypot(target.lx - prev.lx, target.ly - prev.ly) : 999;
    const minStep = toolDef.minStepPx || 16;
    if (dist < minStep) return null;

    // Interpolate smooth seam stamps for continuous cutting beams (`laser`) before evaluating damage at tip
    let skipPrimaryStamp = false;
    if (toolDef.interpStepPx > 0 && prev && dist > toolDef.interpStepPx) {
      const surf = this._ensureSurface(target.layerId);
      if (surf) {
        const steps = clamp(Math.ceil(dist / toolDef.interpStepPx), 1, toolDef.maxInterpSteps || 10);
        for (let i = 1; i <= steps; i++) {
          const u = i / steps;
          const sx = prev.lx + (target.lx - prev.lx) * u;
          const sy = prev.ly + (target.ly - prev.ly) * u;
          const alreadyBreached = this._sampleBreachAt(target.layerId, sx, sy) >= EXT_BREACH_CAP * 0.72;
          const stepSpec = {
            ...(typeof toolDef.buildStamp === "function"
              ? toolDef.buildStamp({ shouldBreach: true, isInternalHit: alreadyBreached, guarded: false, isDragStep: true })
              : toolDef.stamp),
            seed: ++this._stampSeq,
          };
          this._stampSurface(surf, sx, sy, stepSpec);
          if (i === steps) this._recordArmSleeveStamp(target.layerId, sx, sy, stepSpec);
        }
        skipPrimaryStamp = true;
      }
    }

    const prevWorld = prev ? this.engine.transformLayerPoint(prev.layerId, prev.lx, prev.ly) : null;
    const res = this._applyToolDamageAt(hit, rig, {
      ...opts,
      tool: toolId,
      isDragStep: true,
      skipPrimaryStamp,
      dirX: prev ? Math.sign(target.lx - prev.lx) || 1 : undefined,
      beamFromX: prevWorld?.x,
      beamFromY: prevWorld?.y,
    });

    this._dragLast = { layerId: target.layerId, lx: target.lx, ly: target.ly };
    return res;
  }

  endDragTool() {
    this._dragLast = null;
  }

  _stepArmPursuit(side, safeDt, wantGuard, goalX, goalY, speedScale, W, H) {
    const p = this._armPursuit[side];
    const layerId = side === "left" ? "arm_left" : "arm_right";
    const disabled = side === "left"
      ? (this.faults.armLDisabled || this.faults.armLSevered)
      : (this.faults.armRDisabled || this.faults.armRSevered);
    const dmgFactor = side === "left" ? this.faults.armLDamageFactor : this.faults.armRDamageFactor;
    const ps = this.status?.flags;
    const armShorted = side === "left" ? Boolean(ps?.armLShorted) : Boolean(ps?.armRShorted);
    const coreTorsoShort = Boolean(ps?.torsoShorted && this.components.power_core.hp < 0.72);
    const stunned = this.faults.coreOffline || armShorted || coreTorsoShort;
    const activeGuard = wantGuard && !disabled && !stunned;

    if (p.poseLockTimer > 0) p.poseLockTimer = Math.max(0, p.poseLockTimer - safeDt);

    // Smooth engage/disengage ramp (~0.17s rise, ~0.26s relax)
    const riseRate = (5.8 - dmgFactor * 2.2) * clamp(speedScale, 0.35, 1.0);
    const fallRate = stunned ? 9.5 : 3.8;
    const targetEng = activeGuard ? 1.0 : 0.0;
    p.engage = clamp(p.engage + (targetEng > p.engage ? riseRate : -fallRate) * safeDt, 0, 1);

    // Chase (goalX, goalY) at finite mechanical servo speed (degrades when damaged -> feintable!)
    if (activeGuard) {
      const clampedGoalX = clamp(goalX, W * 0.16, W * 0.84);
      const clampedGoalY = clamp(goalY, H * 0.09, H * 0.62);
      const maxSpeed = BASE_GUARD_TRACK_SPEED_PX * (1.0 - dmgFactor * 0.52) * clamp(speedScale, 0.35, 1.0);
      const dx = clampedGoalX - p.aimX;
      const dy = clampedGoalY - p.aimY;
      const dist = Math.hypot(dx, dy);
      if (dist > 0.5) {
        const step = Math.min(dist, maxSpeed * safeDt);
        p.aimX += (dx / dist) * step;
        p.aimY += (dy / dist) * step;
      }
    }

    // Choose 3-height guard pose based on arm's CURRENT tracked aimY (never teleporting instantly!)
    let desiredPose = "normal";
    if (activeGuard && p.engage >= 0.24) {
      const cand = this._chooseGuardPoseForY(this._armPoses[side], p.aimY, H);
      if (this.engine?.hasLayerPose?.(layerId, cand)) {
        if (this._armPoses[side] === "normal" || cand === this._armPoses[side] || p.poseLockTimer <= 0) {
          desiredPose = cand;
        } else {
          desiredPose = this._armPoses[side];
        }
      }
    }

    const prevPose = this._armPoses[side];
    if (this.engine && typeof this.engine.setLayerPose === "function" && desiredPose !== prevPose) {
      this.engine.setLayerPose(layerId, desiredPose);
      this.setArmGuardPose(side, desiredPose);
      p.poseLockTimer = POSE_SWITCH_COOLDOWN_SEC;
      if (side === "left") this.threat.armLSwapPop = 1.0;
      else this.threat.armRSwapPop = 1.0;
    }

    // Solve clean collarbone-anchored rigid guard rotation (0% warping, 0px collarbone gap)
    let targetRot = 0;
    let targetTx = 0;
    let targetTy = 0;
    if (p.engage > 0.02 && !disabled && !stunned) {
      const solved = this._solveArmRigidGuard(side, this._armPoses[side], p.aimX, p.aimY);
      const w = this._armPoses[side] !== "normal" ? clamp((p.engage - 0.12) / 0.42, 0, 1) : p.engage * 0.72;
      targetRot = solved.rot * w;
      targetTx = solved.tx * w;
      targetTy = solved.ty * w;
    }

    const kSteer = 1 - Math.exp(-(stunned ? 16.0 : 16.0) * safeDt);
    p.rot += (targetRot - p.rot) * kSteer;
    p.tx += (targetTx - p.tx) * kSteer;
    p.ty += (targetTy - p.ty) * kSteer;

    const guardName =
      this._armPoses[side] === "guard_high"
        ? "high"
        : this._armPoses[side] === "guard_middle"
        ? "middle"
        : this._armPoses[side] === "guard_low"
        ? "low"
        : activeGuard
        ? p.aimY < H * 0.278 ? "high" : p.aimY < H * 0.428 ? "middle" : "low"
        : "none";

    if (side === "left") {
      this.threat.armLGuard = guardName;
      this.threat.armLGuardPose = this._armPoses.left;
      this.threat.armLGuardAmt = p.engage;
      this.threat.armLRot = p.rot;
      this.threat.armLTx = p.tx;
      this.threat.armLTy = p.ty;
      this.threat.armLAimX = p.aimX;
      this.threat.armLAimY = p.aimY;
    } else {
      this.threat.armRGuard = guardName;
      this.threat.armRGuardPose = this._armPoses.right;
      this.threat.armRGuardAmt = p.engage;
      this.threat.armRRot = p.rot;
      this.threat.armRTx = p.tx;
      this.threat.armRTy = p.ty;
      this.threat.armRAimX = p.aimX;
      this.threat.armRAimY = p.aimY;
    }
  }

  _pickFreeSelfAidArm(preferredSide = null, excludePartId = null) {
    const ps = this.status?.flags;
    const canL =
      !this.faults.armLDisabled &&
      !this.faults.armLSevered &&
      !ps?.armLShorted &&
      excludePartId !== "arm_left";
    const canR =
      !this.faults.armRDisabled &&
      !this.faults.armRSevered &&
      !ps?.armRShorted &&
      excludePartId !== "arm_right";
    if (preferredSide === "left" && canL) return "left";
    if (preferredSide === "right" && canR) return "right";
    if (canL) return "left";
    if (canR) return "right";
    return null;
  }

  /**
   * Autonomous MDS-style Self-Aid state machine:
   *   Priority 1: `brush_off` — peel attached sticky bomb off before detonation
   *   Priority 2: `pat_fire`  — pat down burning reachable part when not guarding a live threat
   *   Priority 3: `plug_leak` — press intact hand over leaking belly fuel tank to suppress gush
   */
  _updateSelfAid(safeDt, W, H, statusFlags) {
    const sa = this.selfAid;
    sa.plugActive = false;

    const coreTorsoShort = Boolean(statusFlags?.torsoShorted && this.components.power_core.hp < 0.72);
    if (!this.autoGuard || this.faults.coreOffline || coreTorsoShort) {
      sa.action = "none";
      sa.armSide = null;
      sa.targetPartId = null;
      sa.phase = 0;
      sa.patAcc = 0;
      this.faults.selfAidAction = "none";
      this.faults.selfAidSide = null;
      this.faults.selfAidPhase = 0;
      return sa;
    }

    // Priority 1: Attached Sticky Bomb -> urgent `brush_off`!
    const bomb = this.ordnance.getFirstStuckBomb();
    if (bomb) {
      const prefSide =
        bomb.partId === "arm_left"
          ? "right"
          : bomb.partId === "arm_right"
          ? "left"
          : bomb.x >= W * 0.5
          ? "left"
          : "right";
      const excludeSelf = bomb.partId === "arm_left" || bomb.partId === "arm_right" ? bomb.partId : null;
      const armSide = this._pickFreeSelfAidArm(prefSide, excludeSelf);
      if (armSide) {
        sa.action = "brush_off";
        sa.armSide = armSide;
        sa.targetPartId = bomb.partId;
        sa.targetX = bomb.x;
        sa.targetY = bomb.y;
        sa.phase += safeDt * 18.0;
        const p = this._armPursuit[armSide];
        const dmgSlow = armSide === "left" ? this.faults.armLDamageFactor : this.faults.armRDamageFactor;
        if (p && p.engage >= 0.42) {
          const brushSpeed = (1.0 - dmgSlow * 0.45) / 0.88;
          bomb.brushProgress = (bomb.brushProgress || 0) + safeDt * brushSpeed;
          if (bomb.brushProgress >= 1.0) {
            const flingDir = armSide === "left" ? 1 : -1;
            this.ordnance.brushOff(bomb, flingDir);
            this.onSfx("dmg_guard", {});
            if (this.engine?.vfx?.spawnPartShortCircuit) {
              this.engine.vfx.spawnPartShortCircuit(bomb.x, bomb.y, 0.75);
            }
            if (this._bubbleCooldown <= 0) {
              this.onBubble("bomb_brushed_off");
              this._bubbleCooldown = 3.8;
            }
          }
        }
        this.faults.selfAidAction = sa.action;
        this.faults.selfAidSide = sa.armSide;
        this.faults.selfAidPhase = sa.phase;
        return sa;
      }
    }

    // Priority 2 & 3 run when no live cursor threat is currently demanding preemptive guard
    const liveThreatUrgent = this.threat.visionActive || this._preemptiveHoldTimer > 0.12;

    // Priority 2: Reachable burning part -> `pat_fire`
    if (!liveThreatUrgent && statusFlags?.anyFire) {
      const reachableFireOrder = ["torso_base", "head_base", "neck_collar", "jaw_lower", "arm_left", "arm_right"];
      let fireInst = null;
      for (let i = 0; i < reachableFireOrder.length; i++) {
        const pid = reachableFireOrder[i];
        if (this.debris.isSevered(pid)) continue;
        const e = this.status.getEffect(pid, "fire");
        if (e) {
          fireInst = e;
          break;
        }
      }
      if (fireInst) {
        const pt = this.status.resolveWorldPoint(fireInst);
        const prefSide =
          fireInst.partId === "arm_left"
            ? "right"
            : fireInst.partId === "arm_right"
            ? "left"
            : pt.x >= W * 0.5
            ? "left"
            : "right";
        const excludePart = fireInst.partId === "arm_left" || fireInst.partId === "arm_right" ? fireInst.partId : null;
        const armSide = this._pickFreeSelfAidArm(prefSide, excludePart);
        if (armSide) {
          if (sa.action !== "pat_fire") {
            sa.patAcc = 0;
            if (this._bubbleCooldown <= 0 && sa.bubbleSentFor !== "pat_fire") {
              sa.bubbleSentFor = "pat_fire";
              this.onBubble("self_aid_pat");
              this._bubbleCooldown = 4.6;
            }
          }
          sa.action = "pat_fire";
          sa.armSide = armSide;
          sa.targetPartId = fireInst.partId;
          sa.targetX = pt.x;
          sa.targetY = pt.y;
          sa.phase += safeDt * 14.5;
          const p = this._armPursuit[armSide];
          if (p && p.engage >= 0.48) {
            sa.patAcc += safeDt;
            if (sa.patAcc >= 0.34) {
              sa.patAcc -= 0.34;
              this.status.suppressFire(fireInst.partId, 3.2);
              if (this.engine?.vfx?.spawnBreachLeak) {
                this.engine.vfx.spawnBreachLeak(pt.x, pt.y, "smoke", 0.9);
              }
              if (this._canPlayToolSfx("touch_armor", 0.28)) {
                this.onSfx("touch_armor", {});
              }
            }
          }
          this.faults.selfAidAction = sa.action;
          this.faults.selfAidSide = sa.armSide;
          this.faults.selfAidPhase = sa.phase;
          return sa;
        }
      }
    }

    // Priority 3: Leaking belly fuel tank -> `plug_leak` (clutch abdomen with intact hand!)
    const tank = this.components.fuel_tank;
    if (!liveThreatUrgent && tank.leaking && tank.fuel > 0.01) {
      const armSide = this._pickFreeSelfAidArm("left");
      if (armSide) {
        const rect = this._componentRects.fuel_tank || [660, 990, 1092, 1310];
        const fx = (rect[0] + rect[2]) * 0.5;
        const fy = (rect[1] + rect[3]) * 0.5;
        const pt =
          this.engine && typeof this.engine.transformLayerPoint === "function"
            ? this.engine.transformLayerPoint("torso_base", fx, fy)
            : { x: fx, y: fy };
        if (sa.action !== "plug_leak" && this._bubbleCooldown <= 0 && sa.bubbleSentFor !== "plug_leak") {
          sa.bubbleSentFor = "plug_leak";
          this.onBubble("self_aid_plug");
          this._bubbleCooldown = 4.8;
        }
        sa.action = "plug_leak";
        sa.armSide = armSide;
        sa.targetPartId = "torso_base";
        sa.targetX = pt.x;
        sa.targetY = pt.y;
        sa.phase += safeDt * 3.2;
        const p = this._armPursuit[armSide];
        sa.plugActive = Boolean(p && p.engage >= 0.58);
        this.faults.selfAidAction = sa.action;
        this.faults.selfAidSide = sa.armSide;
        this.faults.selfAidPhase = sa.phase;
        return sa;
      }
    }

    sa.action = "none";
    sa.armSide = null;
    sa.targetPartId = null;
    sa.phase = 0;
    sa.patAcc = 0;
    sa.bubbleSentFor = null;
    this.faults.selfAidAction = "none";
    this.faults.selfAidSide = null;
    this.faults.selfAidPhase = 0;
    return sa;
  }

  /**
   * Step thermal ember cooling, real-time physical arm pursuit, blindness delayed guard,
   * autonomous self-aid (`brush_off`, `pat_fire`, `plug_leak`), 2D ordnance & severed debris,
   * periodic MDS short-circuit stuns, fuel-tank oil draining, and breach-anchored VFX emitters.
   */
  update(dt, rig = null) {
    if (!this.enabled) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;

    if (this._hitstopTimer > 0) this._hitstopTimer = Math.max(0, this._hitstopTimer - safeDt);
    if (this._hitstopCooldown > 0) this._hitstopCooldown = Math.max(0, this._hitstopCooldown - safeDt);
    if (this._bubbleCooldown > 0) this._bubbleCooldown = Math.max(0, this._bubbleCooldown - safeDt);
    if (this.faults.opticGlitchTimer > 0) this.faults.opticGlitchTimer = Math.max(0, this.faults.opticGlitchTimer - safeDt);
    if (this.faults.shockTimer > 0) this.faults.shockTimer = Math.max(0, this.faults.shockTimer - safeDt);
    for (const [k, rem] of this._toolSfxCooldowns) {
      if (rem <= safeDt) this._toolSfxCooldowns.delete(k);
      else this._toolSfxCooldowns.set(k, rem - safeDt);
    }

    // Step 2D severed limb debris & ballistic attached ordnance (sticky bombs)
    this.debris.update(safeDt, this.engine);
    this.ordnance.update(safeDt, this, rig);

    // Step MDS per-part status effects (`short_circuit`, `fire`, `oil_leak`) independently per part!
    const statusFlags = this.status.update(safeDt);
    this.faults.partStatus = statusFlags;
    this.faults.shortCircuitStunTimer = statusFlags.anyShorted ? 0.1 : 0;
    if (statusFlags.burningTorso) {
      this.faults.overheatBoost = Math.max(this.faults.overheatBoost, 1.35);
    }

    // 1. Evaluate physical guard target (preemptive vision vs 1-eye blind-side hesitation vs blind post-hit delayed guard)
    const t = this.threat;
    if (t.armLGuardFlash > 0) t.armLGuardFlash = Math.max(0, t.armLGuardFlash - safeDt * 4.5);
    if (t.armRGuardFlash > 0) t.armRGuardFlash = Math.max(0, t.armRGuardFlash - safeDt * 4.5);
    if (t.armLSwapPop > 0) t.armLSwapPop = Math.max(0, t.armLSwapPop - safeDt * 6.4);
    if (t.armRSwapPop > 0) t.armRSwapPop = Math.max(0, t.armRSwapPop - safeDt * 6.4);

    let guardGoalActive = false;
    let goalX = W * 0.5;
    let goalY = H * 0.35;
    let speedScaleL = 1.0;
    let speedScaleR = 1.0;
    let blindGuardActive = false;

    const canSee = this.hasWorkingVision();
    if (this.autoGuard && !this.faults.coreOffline) {
      if (canSee) {
        // Working optics: preemptively track approaching threat (with brief stance-hold hysteresis)
        this._blindReaction.pending = false;
        this._blindReaction.active = false;
        if (t.visionActive) {
          this._preemptiveHoldTimer = PREEMPTIVE_HOLD_SEC;
          this._lastSeenThreatX = t.x;
          this._lastSeenThreatY = t.y;
        } else if (this._preemptiveHoldTimer > 0) {
          // If cursor moved clearly below guardable height (e.g. down to feet), drop guard immediately
          if (t.active && t.normY > 0.72) {
            this._preemptiveHoldTimer = 0;
          } else {
            this._preemptiveHoldTimer = Math.max(0, this._preemptiveHoldTimer - safeDt);
          }
        }

        if (this._preemptiveHoldTimer > 0) {
          goalX = this._lastSeenThreatX;
          goalY = this._lastSeenThreatY;
          const goalNormX = goalX / W;

          // 1-eye degraded peripheral vision on the destroyed eye's side
          const leftEyeDeadOnly = this.faults.opticLBroken && !this.faults.opticRBroken; // viewer's RIGHT is blind side
          const rightEyeDeadOnly = this.faults.opticRBroken && !this.faults.opticLBroken; // viewer's LEFT is blind side
          const onDeadLeftSide = leftEyeDeadOnly && goalNormX > 0.53;
          const onDeadRightSide = rightEyeDeadOnly && goalNormX < 0.47;

          if (onDeadLeftSide) {
            this._blindSideHesitation.left += safeDt;
            if (this._blindSideHesitation.left >= ONE_EYE_BLIND_SIDE_HESITATION_SEC) {
              guardGoalActive = true;
              speedScaleL = 0.44;
              speedScaleR = 0.52;
            }
          } else if (onDeadRightSide) {
            this._blindSideHesitation.right += safeDt;
            if (this._blindSideHesitation.right >= ONE_EYE_BLIND_SIDE_HESITATION_SEC) {
              guardGoalActive = true;
              speedScaleR = 0.44;
              speedScaleL = 0.52;
            }
          } else {
            this._blindSideHesitation.left = 0;
            this._blindSideHesitation.right = 0;
            guardGoalActive = true;
          }
        } else {
          this._blindSideHesitation.left = 0;
          this._blindSideHesitation.right = 0;
        }
      } else {
        // Completely blind (both eyes destroyed): ZERO preemptive reaction; belatedly guard last struck spot after latency!
        this._preemptiveHoldTimer = 0;
        const br = this._blindReaction;
        if (br.pending) {
          br.delayTimer -= safeDt;
          if (br.delayTimer <= 0) {
            br.pending = false;
            br.active = true;
          }
        }
        if (br.active) {
          br.holdTimer -= safeDt;
          if (br.holdTimer <= 0) {
            br.active = false;
          } else {
            guardGoalActive = true;
            blindGuardActive = true;
            goalX = br.x;
            goalY = br.y;
            speedScaleL = 0.78;
            speedScaleR = 0.78;
          }
        }
      }
    }

    t.blindGuardActive = blindGuardActive;
    t.blindReactionPending = this._blindReaction.pending;
    t.blindTargetX = this._blindReaction.x;
    t.blindTargetY = this._blindReaction.y;

    // Decide which intact arm(s) engage the current guard target (dual-arm center boxing guard; solo arm compensates!)
    let wantL = false;
    let wantR = false;
    let goalLX = goalX;
    let goalLY = goalY;
    let goalRX = goalX;
    let goalRY = goalY;
    if (guardGoalActive) {
      const gNormX = goalX / W;
      const gNormY = goalY / H;
      const canL = !this.faults.armLDisabled && !this.faults.armLSevered;
      const canR = !this.faults.armRDisabled && !this.faults.armRSevered;
      // Face threats and central torso threats trigger dual-arm convergence; flank threats prioritize the nearer arm
      const dualZone = gNormY < 0.28 || (gNormX >= 0.36 && gNormX <= 0.64);
      wantL = canL && (dualZone || gNormX >= 0.44 || !canR);
      wantR = canR && (dualZone || gNormX <= 0.56 || !canL);

      if (wantL && wantR) {
        // Subtle dual-arm spacing so both gauntlets close seamlessly side-by-side over the target
        const sep = gNormY < 0.28 ? 22 : 16;
        goalLX = goalX + sep;
        goalRX = goalX - sep;
      }
    }

    // Autonomous MDS Self-Aid (`brush_off`, `pat_fire`, `plug_leak`) takes control of a free intact arm
    const sa = this._updateSelfAid(safeDt, W, H, statusFlags);
    if (sa.action !== "none" && sa.armSide) {
      const saY = clamp(sa.targetY, H * 0.12, H * 0.58);
      if (sa.armSide === "left") {
        wantL = true;
        goalLX = sa.targetX;
        goalLY = saY;
        speedScaleL = Math.max(speedScaleL, sa.action === "brush_off" ? 1.0 : 0.85);
      } else {
        wantR = true;
        goalRX = sa.targetX;
        goalRY = saY;
        speedScaleR = Math.max(speedScaleR, sa.action === "brush_off" ? 1.0 : 0.85);
      }
    }

    this._stepArmPursuit("left", safeDt, wantL, goalLX, goalLY, speedScaleL, W, H);
    this._stepArmPursuit("right", safeDt, wantR, goalRX, goalRY, speedScaleR, W, H);

    // Subtle combat stance hunch & elevation crouch so guard arms stay anatomically planted
    const anyArmGuardActive =
      (wantL && !statusFlags.armLShorted) || (wantR && !statusFlags.armRShorted);
    const anyGuard =
      anyArmGuardActive &&
      !this.faults.coreOffline &&
      !(statusFlags.torsoShorted && this.components.power_core.hp < 0.72);
    const wantBrace = anyGuard ? 1.0 : 0.0;
    t.braceAmt += (wantBrace - t.braceAmt) * (1 - Math.exp(-7.5 * safeDt));
    const wantSide = anyGuard ? clamp((goalX / W - 0.5) * 2.2, -1, 1) : 0;
    t.braceSide += (wantSide - t.braceSide) * (1 - Math.exp(-8.0 * safeDt));
    const wantCrouchY = anyGuard
      ? clamp(((goalY / H) - 0.35) * 85.0, -14.0, 28.0)
      : this.faults.coreOffline
      ? 18.0
      : 0.0;
    t.braceCrouchY += (wantCrouchY - t.braceCrouchY) * (1 - Math.exp(-7.0 * safeDt));

    // 2. Fuel tank active draining while leaking (suppressed 70% while `plug_leak` hand covers abdomen!)
    const tank = this.components.fuel_tank;
    const plugScale = this.selfAid.plugActive ? 0.30 : 1.0;
    if (tank.leaking && tank.fuel > 0) {
      const drainRate = (0.010 + (1.0 - tank.hp) * 0.022) * plugScale;
      tank.fuel = Math.max(0, tank.fuel - drainRate * safeDt);
      this.faults.fuelLevel = tank.fuel;
      if (tank.fuel <= 0.001) {
        tank.fuel = 0;
        tank.leaking = false;
        this.faults.oilLeakActive = false;
      }
    }

    // 3. Cool down glowing molten thermal pixels (alpha channel) cleanly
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

    // 4. Emit localized breach-anchored sparks, smoke wisps & anatomy-accurate oil droplets
    const vfx = this.engine?.vfx;
    if (vfx && typeof vfx.spawnBreachLeak === "function" && this._breachSites.length > 0) {
      for (let i = 0; i < this._breachSites.length; i++) {
        const b = this._breachSites[i];
        const inten = b.intensity;
        const isFuelTank = b.kind === "fuel_tank";
        const isCore = b.kind === "power_core";
        const isOptic = b.kind === "optic";
        const isHydraulic = b.kind === "hydraulic";
        const isSocket = b.kind === "socket";

        const sparkRate = isSocket ? 2.6 : isCore ? 1.85 : isOptic ? 0.85 : isFuelTank ? 0.35 : 0.65;
        const smokeRate = isSocket ? 1.8 : isCore ? 2.15 : isOptic ? 0.70 : 1.0;
        // High-volume continuous fuel gush from leaking belly fuel tank (suppressed 70% while plugged!);
        // keep non-fuel hydraulic limb oil leaks untouched at their subtle 0.25/s rate.
        const oilRate =
          isFuelTank && tank.leaking && tank.fuel > 0
            ? (9.5 + (1.0 - tank.hp) * 14.0) * plugScale
            : isSocket
            ? 0.45
            : isHydraulic
            ? 0.25
            : 0.0;

        b.sparkAcc += safeDt * sparkRate * inten;
        b.smokeAcc += safeDt * smokeRate * inten;
        if (oilRate > 0) b.oilAcc += safeDt * oilRate * inten;

        let worldPt = null;
        if (b.sparkAcc >= 1.0) {
          b.sparkAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          vfx.spawnBreachLeak(worldPt.x, worldPt.y, "spark", inten);
        }
        if (b.smokeAcc >= 1.0) {
          b.smokeAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          vfx.spawnBreachLeak(worldPt.x, worldPt.y, "smoke", isCore ? inten * 1.35 : inten);
        }
        if (b.oilAcc >= 1.0) {
          b.oilAcc -= 1.0;
          worldPt = worldPt || this.engine.transformLayerPoint(b.layerId, b.lx, b.ly);
          if (isFuelTank && typeof vfx.spawnFuelLeak === "function") {
            vfx.spawnFuelLeak(worldPt.x, worldPt.y, inten, tank.ruptured);
          } else {
            vfx.spawnBreachLeak(worldPt.x, worldPt.y, "oil", inten * 0.8);
          }
        }
      }
    }
  }
}
