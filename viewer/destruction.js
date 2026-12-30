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
  DanglingCableManager,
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
  DanglingCableManager,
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
  "pelvis_base",
  "leg_left",
  "leg_right",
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

// MDS-aligned physical defense timings (calm over margins, snappy raise on body hover, prompt lower on exit)
const PREEMPTIVE_HOLD_SEC = 0.14;
const CALM_AIM_DWELL_SEC = 0.09;
const ALERT_AIM_DWELL_SEC = 0.02;
const COMBAT_ALERT_SEC = 5.0;
const BLIND_REACTION_LATENCY_SEC = 0.36;
const BLIND_GUARD_HOLD_SEC = 2.65;
const ONE_EYE_BLIND_SIDE_HESITATION_SEC = 0.42;
const ONE_EYE_SEEING_SIDE_HESITATION_SEC = 0.10;
const DROWSY_GUARD_HESITATION_SEC = 0.52;
const DROWSY_GUARD_SPEED_SCALE = 0.28;
const POSE_SWITCH_COOLDOWN_SEC = 0.24;
const BASE_GUARD_TRACK_SPEED_PX = 1850; // Crisp hydraulic tracking without jittery pose oscillation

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
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul((seed * 1000) | 0, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) * 2.3283064365386963e-10;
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
 *   t in [0, 0.48] along upper arm (shoulder -> elbow), [0.48, 1.32] along forearm & fist
 *   s in [-1.5, 1.5] across arm width (+ = outer metallic armor side, - = inner bicep/palm side)
 *
 * When `bone.forearmFront === true` (guard poses where the raised forearm occludes the upper arm),
 * any point inside the foreground forearm capsule ALWAYS maps to the forearm segment so forearm
 * battle scars never jump back onto the tricep/upper arm when lowering to idle!
 */
export function projectPointToArmSleeve(bone, lx, ly) {
  if (!bone || !bone.shoulder || !bone.elbow || !bone.wrist) return null;
  const uhw = Math.max(24, Number(bone.upperHalfWidth ?? bone.halfWidth) || 135);
  const fhw = Math.max(24, Number(bone.forearmHalfWidth ?? bone.halfWidth) || 125);
  const sideSign = bone.sideSign || 1;
  const segs = [
    { a: bone.shoulder, b: bone.elbow, t0: 0.0, t1: 0.48, hw: uhw, maxU: 1.0 },
    { a: bone.elbow, b: bone.wrist, t0: 0.48, t1: 1.0, hw: fhw, maxU: 1.32 },
  ];

  const evals = [null, null];
  for (let i = 0; i < 2; i++) {
    const seg = segs[i];
    const ax = seg.a[0], ay = seg.a[1];
    const bx = seg.b[0], by = seg.b[1];
    const vx = bx - ax, vy = by - ay;
    const len2 = Math.max(1, vx * vx + vy * vy);
    const len = Math.sqrt(len2);
    const rawU = ((lx - ax) * vx + (ly - ay) * vy) / len2;
    const u = clamp(rawU, 0, seg.maxU);
    const px = ax + vx * u;
    const py = ay + vy * u;
    const dx = lx - px;
    const dy = ly - py;
    const dist = Math.hypot(dx, dy);
    // Consistent outer-armor normal across all 4 poses: (+s = outer armor, -s = inner bicep/palm)
    const nx = (vy / len) * sideSign;
    const ny = (-vx / len) * sideSign;
    const signedS = (dx * nx + dy * ny) / seg.hw;
    evals[i] = {
      t: seg.t0 + (seg.t1 - seg.t0) * u,
      s: clamp(signedS, -1.5, 1.5),
      dist,
      rawU,
      hw: seg.hw,
    };
  }

  const upper = evals[0];
  const fore = evals[1];
  if (bone.forearmFront && fore.rawU >= -0.10 && fore.rawU <= 1.38 && fore.dist <= fore.hw * 1.08) {
    return fore;
  }
  return fore.dist < upper.dist ? fore : upper;
}

/**
 * Unproject normalized arm sleeve coordinates `(t, s)` back into layer-local `(x, y)`
 * on any target pose (`normal`, `guard_high`, `guard_middle`, `guard_low`) using its 3-point bone.
 */
export function unprojectArmSleeveToPoint(bone, t, s) {
  if (!bone || !bone.shoulder || !bone.elbow || !bone.wrist) return null;
  const uhw = Math.max(24, Number(bone.upperHalfWidth ?? bone.halfWidth) || 135);
  const fhw = Math.max(24, Number(bone.forearmHalfWidth ?? bone.halfWidth) || 125);
  const sideSign = bone.sideSign || 1;
  const ct = clamp(t, 0, 1.32);
  let a, b, u, hw;
  if (ct <= 0.48) {
    a = bone.shoulder;
    b = bone.elbow;
    u = ct / 0.48;
    hw = uhw;
  } else {
    a = bone.elbow;
    b = bone.wrist;
    u = (ct - 0.48) / 0.52;
    hw = fhw;
  }
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len = Math.max(1, Math.hypot(vx, vy));
  const nx = (vy / len) * sideSign;
  const ny = (-vx / len) * sideSign;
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
    this._deterministicSeeded = false;
    this._dragLast = null;
    this._dragSnapshotTimer = 0;
    this._dragSnapshotDirty = false;
    this._toolSfxCooldowns = new Map();
    this._bubbleCooldown = 0;
    this._hitstopTimer = 0;
    this._hitstopCooldown = 0;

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
    // Phase D4+: 2D severed limb debris, ballistic attached ordnance & 3-segment FK dangling cables
    this.debris = new SeveredDebrisManager();
    this.ordnance = new OrdnanceManager();
    this.dangling = new DanglingCableManager();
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
    this._aimDwellTimer = 0;
    this._combatAlertTimer = 0;
    this._lastSeenThreatX = 876;
    this._lastSeenThreatY = 700;
    this._blindSideHesitation = { left: 0, right: 0, seeing: 0 };
    this._stateGuardHesitation = 0;
    this._lastHesitationX = 876;
    this._lastHesitationY = 700;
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

    // Pre-bound reusable callback, scratch objects & shared BFS buffers (0-alloc hot loops, 1 shared set)
    this._onDebrisSfx = (sfxKey, meta) => {
      if (this._canPlayToolSfx(sfxKey, 0.16)) this.onSfx(sfxKey, meta);
    };
    this._onDebrisExpired = (partId, renderPartIds) => {
      if (!this.engine || typeof this.engine.releaseLayerInternal !== "function") return;
      if (Array.isArray(renderPartIds) && renderPartIds.length > 0) {
        for (let i = 0; i < renderPartIds.length; i++) {
          this.engine.releaseLayerInternal(renderPartIds[i]);
        }
      } else if (partId) {
        this.engine.releaseLayerInternal(partId);
      }
    };
    this._tmpOilAnchor = { layerId: "", lx: 0, ly: 0 };
    this._guardSolveOut = { rot: 0, tx: 0, ty: 0 };
    this._breachUvOut = [0.0, 0.0, 1.0, 1.0];
    this._bfsVisBuf = null;
    this._bfsSeenBuf = null;
    this._bfsQueueBuf = null;
    this._bfsCompStart = null;
    this._bfsCompLen = null;
    this._bfsCompSumX = null;
    this._bfsCompSumY = null;
    this._bfsCompSolid = null;

    this._initCharacterConfig();
  }

  setDeterministicSeed(seed) {
    const s = Number(seed);
    if (Number.isFinite(s)) {
      this._deterministicSeeded = true;
      this._stampSeq = Math.max(1, Math.floor(Math.abs(s)));
      if (this.status) this.status._randSeq = this._stampSeq;
    } else {
      this._deterministicSeeded = false;
    }
  }

  isDeterministicSeeded() {
    return this._deterministicSeeded;
  }

  hasLayer(partId) {
    return Boolean(partId && this.engine?.layerMap?.has(partId));
  }

  tryPlayToolSfx(sfxKey, cooldownSec = 0, meta = {}) {
    if (!this._canPlayToolSfx(sfxKey, cooldownSec)) return false;
    this.onSfx(sfxKey, meta);
    return true;
  }

  tryEmitBubble(key, cooldownSec = 4.0) {
    if (!key || this._bubbleCooldown > 0) return false;
    this.onBubble(key);
    this._bubbleCooldown = cooldownSec;
    return true;
  }

  notifyStateChange() {
    this.onStateChange(this.getSnapshot());
  }

  projectArmPointForPart(partId, lx, ly) {
    const armKey = partId === "arm_left" ? "left" : partId === "arm_right" ? "right" : null;
    if (!armKey) return null;
    const pose = this._armPoses[armKey] || "normal";
    const bone = this._armBones[armKey]?.[pose] || this._armBones[armKey]?.normal;
    if (!bone) return null;
    return projectPointToArmSleeve(bone, lx, ly);
  }

  stampFireSoot(partId, lx, ly, initial = false) {
    const surf = this._ensureSurface(partId);
    if (!surf) return;
    const r = initial ? 42 : 28;
    const spec = {
      breachRadiusPx: 0,
      scorchRadiusPx: r,
      scorchStrength: initial ? 0.55 : 0.32,
      heatRadiusPx: initial ? 34 : 24,
      heatStrength: initial ? 0.85 : 0.58,
      heatRing: false,
      crackRadiusPx: 0,
      crackRays: 0,
      seed: ++this._stampSeq,
    };
    this._stampSurface(surf, lx, ly, spec);
  }

  _ensureLayerInternalReady(layerId) {
    if (!this.engine || typeof this.engine.ensureLayerInternalLoaded !== "function") return;
    this.engine.ensureLayerInternalLoaded(layerId);
    const layer = this.engine.layerMap?.get(layerId);
    if (
      (layerId === "arm_left" || layerId === "arm_right") &&
      layer?.activePose &&
      layer.activePose !== "normal" &&
      typeof this.engine.ensureArmGuardInternalLoaded === "function"
    ) {
      this.engine.ensureArmGuardInternalLoaded(layerId, layer.activePose);
    }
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
      swapOffRot: 0,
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
      leg_left: 1.0,
      leg_right: 1.0,
      tail_back: 1.0,
      head_base: 1.0,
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
      legLSevered: false,
      legRSevered: false,
      headSevered: false,
      armLDamageFactor: 0, // 0..1 degrades servo speed & adds tremor before full disable
      armRDamageFactor: 0,
      overheatBoost: 0,
      fuelLevel: 1.0,
      oilLeakActive: false,
      coreShutdownConvulseTimer: 0,
      shockTimer: 0,
      partStatus: this.status ? this.status.flags : null,
      severedParts: {
        arm_left: false,
        arm_right: false,
        leg_left: false,
        leg_right: false,
        tail_back: false,
        head_base: false,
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

    const buildPoseCalib = (side, poseName, defaultShield, rotRange, protractMaxPx, shrugMaxPx) => {
      const custom = gc?.[side]?.[poseName];
      if (custom && custom.rotRange) {
        return {
          ...custom,
          protractMaxPx: custom.protractMaxPx ?? protractMaxPx,
          shrugMaxPx: custom.shrugMaxPx ?? shrugMaxPx,
        };
      }
      const bone = this._armBones[side]?.[poseName];
      const shield = custom?.shield || (bone
        ? [
            bone.elbow[0] * 0.22 + bone.wrist[0] * 0.78,
            bone.elbow[1] * 0.22 + bone.wrist[1] * 0.78,
          ]
        : defaultShield);
      return { shield, rotRange, protractMaxPx, shrugMaxPx };
    };

    this._guardCalib = {
      left: {
        pivot: [pivL[0], pivL[1]],
        collarAnchor: gc?.left?.collarAnchor || [pivL[0] + 84.0, pivL[1] - 51.0],
        guard_high: buildPoseCalib("left", "guard_high", [W * 0.58, H * 0.18], [-0.07, 0.07], 6, 0),
        guard_middle: buildPoseCalib("left", "guard_middle", [W * 0.63, H * 0.35], [-0.08, 0.105], 12, 0),
        guard_low: buildPoseCalib("left", "guard_low", [W * 0.68, H * 0.53], [-0.08, 0.105], 12, 0),
        normal: buildPoseCalib("left", "normal", [W * 0.80, H * 0.48], [-0.07, 0.09], 8, 0),
      },
      right: {
        pivot: [pivR[0], pivR[1]],
        collarAnchor: gc?.right?.collarAnchor || [pivR[0] - 84.0, pivR[1] - 51.0],
        guard_high: buildPoseCalib("right", "guard_high", [W * 0.42, H * 0.18], [-0.07, 0.07], 6, 0),
        guard_middle: buildPoseCalib("right", "guard_middle", [W * 0.37, H * 0.35], [-0.105, 0.08], 12, 0),
        guard_low: buildPoseCalib("right", "guard_low", [W * 0.32, H * 0.53], [-0.105, 0.08], 12, 0),
        normal: buildPoseCalib("right", "normal", [W * 0.20, H * 0.48], [-0.09, 0.07], 8, 0),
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
    this.dangling.clear();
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
    this._aimDwellTimer = 0;
    this._combatAlertTimer = 0;
    this._blindSideHesitation.left = 0;
    this._blindSideHesitation.right = 0;
    this._blindSideHesitation.seeing = 0;
    this._stateGuardHesitation = 0;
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
      if (this.tool === "hand") this.tool = "hammer";
      // On-demand memory policy: load guard exterior poses only if Auto Guard is active;
      // internal anatomy (0.75x staged, no mipmaps) & dangling wire textures load lazily on first hit / severance.
      if (this.autoGuard && this.engine && typeof this.engine.ensureGuardPosesLoaded === "function") {
        this.engine.ensureGuardPosesLoaded();
      } else if (this.autoGuard && this.engine && typeof this.engine.ensureInternalTexturesLoaded === "function") {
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

  isHandTool() {
    return this.tool === "hand";
  }

  setTool(toolId) {
    if (toolId !== "hand" && !getDestructionTool(toolId)) return;
    this.tool = toolId;
    this._dragLast = null;
    if (toolId === "hand") {
      this.threat.active = false;
      this.threat.visionActive = false;
      this._preemptiveHoldTimer = 0;
      this._aimDwellTimer = 0;
      this._combatAlertTimer = 0;
      this._stateGuardHesitation = 0;
      this._blindSideHesitation.left = 0;
      this._blindSideHesitation.right = 0;
      this._blindSideHesitation.seeing = 0;
    }
    this.onStateChange(this.getSnapshot());
  }

  setAutoGuard(on) {
    const next = Boolean(on);
    if (next === this.autoGuard) return;
    this.autoGuard = next;
    if (!this.autoGuard) {
      this.threat.armLGuard = "none";
      this.threat.armRGuard = "none";
      this._preemptiveHoldTimer = 0;
      this._blindReaction.pending = false;
      this._blindReaction.active = false;
      this._blindReaction.holdTimer = 0;
      if (this.engine && typeof this.engine.disposeGuardPoses === "function") {
        this.engine.disposeGuardPoses();
      }
      this.setArmGuardPose("left", "normal");
      this.setArmGuardPose("right", "normal");
    } else if (this.enabled && this.engine && typeof this.engine.ensureGuardPosesLoaded === "function") {
      this.engine.ensureGuardPosesLoaded();
    }
    this.onStateChange(this.getSnapshot());
  }

  hasLayerSurface(layerId) {
    return this._surfaces.has(layerId);
  }

  hasAnyDamage() {
    return (
      this._surfaces.size > 0 ||
      this.faults.totalHits > 0 ||
      this.debris.hasAnySevered() ||
      this.ordnance.hasActiveOrdnance()
    );
  }

  getIntegritySummary(out = { outer: 1, inner: 1 }) {
    let outerSum = 0;
    let outerCnt = 0;
    const layerMap = this.engine?.layerMap;
    for (const k in this.zones) {
      // Skip optional wing zones on wingless characters (e.g. Mecha-Shark) so Outer Armor spans 100% -> 0%
      if ((k === "wing_left" || k === "wing_right") && layerMap && !layerMap.has(k)) continue;
      outerSum += clamp(this.zones[k], 0, 1);
      outerCnt++;
    }
    let innerSum = 0;
    let innerCnt = 0;
    for (const k in this.components) {
      innerSum += clamp(this.components[k]?.hp ?? 1, 0, 1);
      innerCnt++;
    }
    out.outer = outerCnt > 0 ? clamp(outerSum / outerCnt, 0, 1) : 1;
    out.inner = innerCnt > 0 ? clamp(innerSum / innerCnt, 0, 1) : 1;
    return out;
  }

  getSeveredDebris() {
    return this.enabled ? this.debris.getRenderList() : null;
  }

  getOrdnanceVisuals() {
    return this.enabled ? this.ordnance.getVisuals() : null;
  }

  getDanglingCables() {
    return this.enabled ? this.dangling.getRenderList() : null;
  }

  hasWorkingVision() {
    if (this.faults.coreOffline || this.faults.headSevered) return false;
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
      hasDamage: this.hasAnyDamage(),
      totalHits: this.faults.totalHits,
      totalBreaches: this.faults.totalBreaches,
      internalHits: this.faults.internalHits,
      armLDisabled: this.faults.armLDisabled,
      armRDisabled: this.faults.armRDisabled,
      opticLBroken: this.faults.opticLBroken,
      opticRBroken: this.faults.opticRBroken,
      blind: this.faults.blind,
      headSevered: this.faults.headSevered,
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
      surf.wear = null;
    }
    this._surfaces.clear();
    this._bfsVisBuf = null;
    this._bfsSeenBuf = null;
    this._bfsQueueBuf = null;
    this._bfsCompStart = null;
    this._bfsCompLen = null;
    this._bfsCompSumX = null;
    this._bfsCompSumY = null;
    this._bfsCompSolid = null;
  }

  repairAll(withEffects = true) {
    const hadDamage = this.hasAnyDamage();
    this.disposeSurfaces();
    if (this.engine && typeof this.engine.disposeDamagedInternals === "function") {
      this.engine.disposeDamagedInternals();
    }
    this.zones = this._createFreshZones();
    this.components = this._createFreshComponents();
    this.status.clear();
    this.debris.clear();
    this.ordnance.clear();
    this.dangling.clear();
    this._severIntegrity = this._createFreshSeverIntegrity();
    this.selfAid = this._createFreshSelfAid();
    this.faults = this._createFreshFaults();
    // Restore any hidden severed layer & attached child opacities immediately
    if (this.engine?.layerMap) {
      for (const pid of SEVERABLE_PART_IDS) {
        const layer = this.engine.layerMap.get(pid);
        if (layer?.pose) layer.pose.opacity = 1.0;
        const children = SEVERABLE_PARTS[pid]?.attachedChildren;
        if (Array.isArray(children)) {
          for (let i = 0; i < children.length; i++) {
            const cl = this.engine.layerMap.get(children[i]);
            if (cl?.pose) cl.pose.opacity = 1.0;
          }
        }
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
    if (this.engine?.vfx?.clearFluid) {
      this.engine.vfx.clearFluid();
    }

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

  /**
   * Return padded UV AABB `[minU, minV, maxU, maxV]` covering all breached pixels on `layerId`
   * (or `[2, 2, -1, -1]` when unbreached so VERT_BODY skips all 13 `textureLod` taps).
   */
  getLayerBreachUvRect(layerId) {
    const out = this._breachUvOut;
    const surf = this._surfaces.get(layerId);
    if (!surf || surf.breachPx <= 0 || surf.bMinX > surf.bMaxX || surf.bMinY > surf.bMaxY) {
      out[0] = 2.0; out[1] = 2.0; out[2] = -1.0; out[3] = -1.0;
      return out;
    }
    const padU = 38.0 / Math.max(1.0, surf.texRect[2]);
    const padV = 38.0 / Math.max(1.0, surf.texRect[3]);
    out[0] = Math.max(0.0, surf.bMinX / surf.w - padU);
    out[1] = Math.max(0.0, surf.bMinY / surf.h - padV);
    out[2] = Math.min(1.0, (surf.bMaxX + 1) / surf.w + padU);
    out[3] = Math.min(1.0, (surf.bMaxY + 1) / surf.h + padV);
    return out;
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
      if (typeof gl.texStorage2D === "function") {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    const chestSplitY =
      (this.engine?.manifest?.rigConfig?.hitZoneSplits?.torsoChestNormY ?? 0.405) *
      (this.engine?.canvasHeight || 2336);
    const chestSplitMaskY = Math.round(((chestSplitY - tr[1]) / Math.max(1, tr[3])) * h);

    surf = {
      layerId,
      tex,
      data,
      wear: new Uint8Array(w * h),
      w,
      h,
      texRect: [tr[0], tr[1], tr[2], tr[3]],
      dirty: false,
      dMinX: w,
      dMinY: h,
      dMaxX: -1,
      dMaxY: -1,
      hasHeat: false,
      heatCarry: 0,
      hMinX: w,
      hMinY: h,
      hMaxX: -1,
      hMaxY: -1,
      bMinX: w,
      bMinY: h,
      bMaxX: -1,
      bMaxY: -1,
      staticAlphaMask: null,
      opaqueExtPx: 0,
      opaqueChestPx: 0,
      opaqueAbsPx: 0,
      chestSplitMaskY,
      breachCount: 0,
      breachPx: 0,
      wearPx: 0,
      crackPx: 0,
      opaqueBreachPx: 0,
      opaqueWearPx: 0,
      opaqueCrackPx: 0,
      chestBreachPx: 0,
      absBreachPx: 0,
      chestCrackPx: 0,
      absCrackPx: 0,
    };
    this._surfaces.set(layerId, surf);
    return surf;
  }

  _markDirtyRect(surf, x0, y0, x1, y1) {
    const cx0 = clamp(x0 | 0, 0, surf.w - 1);
    const cy0 = clamp(y0 | 0, 0, surf.h - 1);
    const cx1 = clamp(x1 | 0, 0, surf.w - 1);
    const cy1 = clamp(y1 | 0, 0, surf.h - 1);
    if (cx1 < cx0 || cy1 < cy0) return;
    if (cx0 < surf.dMinX) surf.dMinX = cx0;
    if (cy0 < surf.dMinY) surf.dMinY = cy0;
    if (cx1 > surf.dMaxX) surf.dMaxX = cx1;
    if (cy1 > surf.dMaxY) surf.dMaxY = cy1;
    surf.dirty = true;
  }

  /**
   * Sample localized exterior armor fatigue (0..1) around `(lx, ly)` so hitting left chest
   * NEVER weakens intact right chest armor!
   */
  _sampleArmorWearAt(layerId, lx, ly) {
    const surf = this._surfaces.get(layerId);
    if (!surf || !surf.wear) return 0;
    const { mx, my } = this._localToMask(surf, lx, ly);
    const cx = clamp(Math.round(mx), 0, surf.w - 1);
    const cy = clamp(Math.round(my), 0, surf.h - 1);
    let best = 0;
    const x0 = Math.max(0, cx - 1);
    const x1 = Math.min(surf.w - 1, cx + 1);
    const y0 = Math.max(0, cy - 1);
    const y1 = Math.min(surf.h - 1, cy + 1);
    for (let py = y0; py <= y1; py++) {
      const row = py * surf.w;
      for (let px = x0; px <= x1; px++) {
        const v = surf.wear[row + px];
        if (v > best) best = v;
      }
    }
    return best / 255.0;
  }

  /**
   * Accumulate localized exterior armor fatigue (0..255) over a circular impact footprint.
   * Returns the updated peak local fatigue (0..1) at the impact center.
   */
  _addArmorWear(surf, lx, ly, radiusPx, delta) {
    if (!surf || !surf.wear || delta <= 0) return 0;
    const { mx, my, scaleX, scaleY } = this._localToMask(surf, lx, ly);
    const rPx = Math.max(8.0, radiusPx || 64);
    const invMaskW = 1.0 / Math.max(1e-6, scaleX);
    const invMaskH = 1.0 / Math.max(1e-6, scaleY);
    const maxRx = Math.ceil(rPx * scaleX);
    const maxRy = Math.ceil(rPx * scaleY);
    const { wear, w, h } = surf;
    const ix0 = Math.max(0, Math.floor(mx - maxRx));
    const ix1 = Math.min(w - 1, Math.ceil(mx + maxRx));
    const iy0 = Math.max(0, Math.floor(my - maxRy));
    const iy1 = Math.min(h - 1, Math.ceil(my + maxRy));
    const addPeak = delta * 255.0;
    for (let py = iy0; py <= iy1; py++) {
      const dyPx = (py - my) * invMaskH;
      const row = py * w;
      for (let px = ix0; px <= ix1; px++) {
        const dxPx = (px - mx) * invMaskW;
        const distPx = Math.hypot(dxPx, dyPx);
        if (distPx > rPx) continue;
        // Flat tough core (0..0.55r) with smooth falloff to edge so nearby follow-up hits build fatigue cleanly
        const t = distPx / rPx;
        const fall = t <= 0.55 ? 1.0 : Math.max(0, 1.0 - (t - 0.55) / 0.45);
        const add = Math.round(addPeak * fall);
        if (add > 0) {
          wear[row + px] = clampByte(wear[row + px] + add);
        }
      }
    }
    const cx = clamp(Math.round(mx), 0, w - 1);
    const cy = clamp(Math.round(my), 0, h - 1);
    return wear[cy * w + cx] / 255.0;
  }

  _getSurfaceRefArea(surf, layer) {
    if (layer && !surf.staticAlphaMask) {
      this._ensureStaticAlphaMask(surf, layer);
    }
    if (surf.opaqueExtPx > 0) return surf.opaqueExtPx;
    const bb = layer?.activeBbox || layer?.def?.bbox;
    const bw = bb ? Math.max(40, bb[2] - bb[0]) : surf.texRect[2];
    const bh = bb ? Math.max(40, bb[3] - bb[1]) : surf.texRect[3];
    const cellArea =
      (surf.texRect[2] / Math.max(1, surf.w)) * (surf.texRect[3] / Math.max(1, surf.h));
    return Math.max(60, Math.round((bw * bh * 0.42) / Math.max(1, cellArea)));
  }

  /**
   * Compute normalized visible surface damage (0..1) on a layer directly from its opaque eroded/gouged
   * pixels so structural severance & HUD outer-armor bars match actual visual hull destruction.
   */
  getLayerVisualDamage(layerId) {
    const surf = this._surfaces.get(layerId);
    if (!surf) return 0;
    const layer = this.engine?.layerMap?.get(layerId);
    const refMaskArea = this._getSurfaceRefArea(surf, layer);
    const weighted = surf.opaqueBreachPx * 1.0 + surf.opaqueWearPx * 0.65 + surf.opaqueCrackPx * 0.16;
    return clamp(weighted / Math.max(1, refMaskArea), 0, 1);
  }

  /**
   * Synchronize a zone's exterior durability (`this.zones[zoneKey]`, backing HUD Outer Armor) directly
   * with the actual opaque pixels eroded on its underlying layer(s) (and 0% when severed).
   */
  _syncZoneIntegrityFromVisual(zoneKey) {
    if (!zoneKey || !(zoneKey in this.zones)) return;
    const evalLayerRemaining = (layerId) => {
      if (this.debris?.isSevered(layerId)) return { rem: 0, weight: 1 };
      const layer = this.engine?.layerMap?.get(layerId);
      if (!layer) return null;
      const surf = this._surfaces.get(layerId);
      if (!surf) return { rem: 1, weight: 1 };
      const refArea = this._getSurfaceRefArea(surf, layer);
      const eroded = clamp((surf.opaqueBreachPx + surf.opaqueCrackPx * 0.18) / Math.max(1, refArea), 0, 1);
      return { rem: 1.0 - eroded, weight: Math.max(1, refArea) };
    };

    if (zoneKey === "chest" || zoneKey === "abs") {
      const torsoSurf = this._surfaces.get("torso_base");
      const torsoLayer = this.engine?.layerMap?.get("torso_base");
      if (torsoSurf && torsoLayer && !torsoSurf.staticAlphaMask) {
        this._ensureStaticAlphaMask(torsoSurf, torsoLayer);
      }
      if (zoneKey === "chest") {
        if (!torsoSurf) {
          this.zones.chest = 1.0;
          return;
        }
        const ref = torsoSurf.opaqueChestPx > 0 ? torsoSurf.opaqueChestPx : Math.max(60, Math.round(this._getSurfaceRefArea(torsoSurf, torsoLayer) * 0.52));
        const eroded = clamp((torsoSurf.chestBreachPx + torsoSurf.chestCrackPx * 0.18) / Math.max(1, ref), 0, 1);
        this.zones.chest = clamp(1.0 - eroded, 0, 1);
        return;
      }
      let remSum = 0;
      let wSum = 0;
      if (torsoSurf) {
        const ref = torsoSurf.opaqueAbsPx > 0 ? torsoSurf.opaqueAbsPx : Math.max(60, Math.round(this._getSurfaceRefArea(torsoSurf, torsoLayer) * 0.48));
        const eroded = clamp((torsoSurf.absBreachPx + torsoSurf.absCrackPx * 0.18) / Math.max(1, ref), 0, 1);
        remSum += (1.0 - eroded) * ref;
        wSum += ref;
      } else if (torsoLayer) {
        remSum += 1.0;
        wSum += 1.0;
      }
      const pelv = evalLayerRemaining("pelvis_base");
      if (pelv) {
        const pw = torsoSurf ? Math.max(1, pelv.weight) : 0.4;
        remSum += pelv.rem * pw;
        wSum += pw;
      }
      if (wSum > 0) this.zones.abs = clamp(remSum / wSum, 0, 1);
      return;
    }

    const zoneLayers =
      zoneKey === "head"
        ? (this.debris?.isSevered("head_base") ? null : ["head_base", "jaw_lower", "brow_l", "brow_r", "neck_collar"])
        : zoneKey === "legs"
        ? (this.engine?.layerMap?.has("leg_left") ? ["leg_left", "leg_right"] : ["legs_base"])
        : zoneKey === "tail"
        ? ["tail_back"]
        : zoneKey === "fin"
        ? ["dorsal_fin"]
        : [zoneKey];

    if (zoneLayers === null) {
      this.zones[zoneKey] = 0.0;
      return;
    }

    let remSum = 0;
    let wSum = 0;
    for (let i = 0; i < zoneLayers.length; i++) {
      const r = evalLayerRemaining(zoneLayers[i]);
      if (!r) continue;
      remSum += r.rem * r.weight;
      wSum += r.weight;
    }
    if (wSum > 0) {
      this.zones[zoneKey] = clamp(remSum / wSum, 0, 1);
    }
  }

  _uploadSurface(surf) {
    const gl = this.engine?.gl;
    if (!gl || !surf?.tex || !surf.data) return;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, surf.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    const hasSub =
      gl.UNPACK_ROW_LENGTH !== undefined &&
      surf.dMinX <= surf.dMaxX &&
      surf.dMinY <= surf.dMaxY;
    if (hasSub) {
      const x0 = clamp(surf.dMinX, 0, surf.w - 1);
      const y0 = clamp(surf.dMinY, 0, surf.h - 1);
      const subW = clamp(surf.dMaxX, x0, surf.w - 1) - x0 + 1;
      const subH = clamp(surf.dMaxY, y0, surf.h - 1) - y0 + 1;
      if (subW === surf.w && subH === surf.h) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, surf.w, surf.h, gl.RGBA, gl.UNSIGNED_BYTE, surf.data);
      } else {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, surf.w);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, subW, subH, gl.RGBA, gl.UNSIGNED_BYTE, surf.data);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      }
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, surf.w, surf.h, gl.RGBA, gl.UNSIGNED_BYTE, surf.data);
    }

    surf.dirty = false;
    surf.dMinX = surf.w;
    surf.dMinY = surf.h;
    surf.dMaxX = -1;
    surf.dMaxY = -1;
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
          const cellIdx = py * w + px;
          const idx = cellIdx * 4 + 1;
          if (data[idx] < add) {
            const prevG = data[idx];
            const nextG = clampByte(Math.max(prevG, add));
            data[idx] = nextG;
            if (prevG < 115 && nextG >= 115) {
              surf.crackPx++;
              const sm = surf.staticAlphaMask;
              if (!sm || (sm[cellIdx] & 1) !== 0) {
                surf.opaqueCrackPx++;
                if (surf.layerId === "torso_base") {
                  if (py < surf.chestSplitMaskY) surf.chestCrackPx++;
                  else surf.absCrackPx++;
                }
              }
            }
          }
        }
      }
    }
  }

  _paintSpiderwebCracks(surf, mx, my, radiusPx, rays, seed, strength = 0.92, scaleX = 1 / MASK_SCALE, scaleY = 1 / MASK_SCALE) {
    for (let i = 0; i < rays; i++) {
      let ang = (i / rays) * Math.PI * 2 + (hash2(i, seed, 1.3) - 0.5) * 0.55;
      let px = mx;
      let py = my;
      const totalLenPx = radiusPx * (0.65 + hash2(i, seed, 4.7) * 0.65);
      const segs = 4;
      for (let k = 0; k < segs; k++) {
        ang += (hash2(i * 11 + k, seed, 7.1) - 0.5) * 0.58;
        const segLenPx = (totalLenPx / segs) * (0.75 + hash2(k, i + seed, 2.9) * 0.5);
        const nx = px + Math.cos(ang) * segLenPx * scaleX;
        const ny = py + Math.sin(ang) * segLenPx * scaleY;
        this._paintCrackLine(surf, px, py, nx, ny, strength * (1.0 - k * 0.16), k === 0 ? 1.45 : 1.05);
        if (k === 1 && hash2(i, k, seed + 13) > 0.48) {
          const forkAng = ang + (hash2(i, seed, 19.2) > 0.5 ? 0.68 : -0.68);
          this._paintCrackLine(
            surf,
            nx,
            ny,
            nx + Math.cos(forkAng) * segLenPx * 0.85 * scaleX,
            ny + Math.sin(forkAng) * segLenPx * 0.85 * scaleY,
            strength * 0.62,
            0.9
          );
        }
        px = nx;
        py = ny;
      }
    }
  }

  _sampleMapAlpha(sm, lx, ly) {
    if (!sm) return 0;
    const sx = Math.round((lx - (sm.offsetX || 0)) / sm.scale);
    const sy = Math.round((ly - (sm.offsetY || 0)) / sm.scale);
    if (sx < 0 || sx >= sm.width || sy < 0 || sy >= sm.height) return 0;
    return sm.channels === 1 ? sm.data[sy * sm.width + sx] : sm.data[(sy * sm.width + sx) * 2];
  }

  /**
   * Built-in mechanical neck bore (torso_base y < 456) and upper neck_collar ring where no
   * internal texture exists must never receive transparent breach cutouts (cracks/scorch/heat only).
   */
  _isProtectedNeckSocket(layerId, cx, cy, intMap) {
    if (layerId === "torso_base") {
      if (cy < 456) return true;
      if (cy < 476 && intMap && this._sampleMapAlpha(intMap, cx, cy) < 180) return true;
      return false;
    }
    if (layerId === "neck_collar") {
      if (cy < 335) return true;
      if (cy < 485) {
        if (!intMap) return true;
        if (
          this._sampleMapAlpha(intMap, cx, cy) < 200 ||
          this._sampleMapAlpha(intMap, cx - 6, cy) < 200 ||
          this._sampleMapAlpha(intMap, cx + 6, cy) < 200 ||
          this._sampleMapAlpha(intMap, cx, cy - 6) < 200 ||
          this._sampleMapAlpha(intMap, cx, cy + 6) < 200
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Stamp an organic irregular sheared-armor breach (2D FBM noise + elliptical impact tilt),
   * progressive exposed-internal charring (`internalDamageDelta`), scorch halo, and optional thermal rim.
   */
  _stampSurface(surf, lx, ly, spec) {
    const { mx, my, scaleX, scaleY } = this._localToMask(surf, lx, ly);
    const breachRPx = spec.breachRadiusPx || 0;
    const internalRPx = spec.internalRadiusPx || breachRPx * 0.92;
    const scorchRPx = spec.scorchRadiusPx || 0;
    const heatRPx = spec.heatRadiusPx || 0;
    const crackRPx = spec.crackRadiusPx || 0;
    const seed = spec.seed || ++this._stampSeq;
    const internalDelta = spec.internalDamageDelta || 0;

    const maxRPx = Math.max(breachRPx * 1.48, internalRPx * 1.35, scorchRPx, heatRPx, 8);
    const { data, w, h } = surf;
    const layer = this.engine?.layerMap?.get(surf.layerId) || null;
    const staticMask = layer ? this._ensureStaticAlphaMask(surf, layer) : null;
    const isTorsoLayer = surf.layerId === "torso_base";
    const isNeckGuardedLayer = isTorsoLayer || surf.layerId === "neck_collar";
    const neckIntMap = isNeckGuardedLayer ? (layer?.internalSampleMap || null) : null;
    const [srx, sry, srw, srh] = surf.texRect;
    const invMaskW = srw / Math.max(1, w);
    const invMaskH = srh / Math.max(1, h);
    const maxRx = Math.ceil(maxRPx * scaleX);
    const maxRy = Math.ceil(maxRPx * scaleY);
    const ix0 = Math.max(0, Math.floor(mx - maxRx));
    const ix1 = Math.min(w - 1, Math.ceil(mx + maxRx));
    const iy0 = Math.max(0, Math.floor(my - maxRy));
    const iy1 = Math.min(h - 1, Math.ceil(my + maxRy));

    const tilt = hash2(seed, lx * 0.013, ly * 0.017) * Math.PI * 2;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const aspect = 0.78 + hash2(seed + 5.1, ly * 0.011, lx * 0.019) * 0.44;
    const invAspect = 1.0 / aspect;
    const jagAmp = spec.jaggedness ?? 0.46;
    const noiseFreqPx = 2.1 / Math.max(16.0, breachRPx || internalRPx || 32.0);
    const chipAng1 = hash2(seed, 3.7, 9.1) * Math.PI * 2;
    const chipAng2 = chipAng1 + 1.4 + hash2(seed, 8.3, 2.4) * 2.1;
    const chipCos1 = Math.cos(chipAng1);
    const chipSin1 = Math.sin(chipAng1);
    const chipCos2 = Math.cos(chipAng2);
    const chipSin2 = Math.sin(chipAng2);

    for (let py = iy0; py <= iy1; py++) {
      const dyPx = (py - my) * invMaskH;
      const cy = sry + (py + 0.5) * invMaskH;
      for (let px = ix0; px <= ix1; px++) {
        const dxPx = (px - mx) * invMaskW;
        const distPx = Math.hypot(dxPx, dyPx);
        if (distPx > maxRPx) continue;
        const idx = (py * w + px) * 4;
        const prevR = data[idx];

        const rx = (dxPx * cosT + dyPx * sinT) * aspect;
        const ry = (-dxPx * sinT + dyPx * cosT) * invAspect;
        const ellipDistPx = Math.hypot(rx, ry);
        const cx = srx + (px + 0.5) * invMaskW;
        const fbm = fbmNoise2D(cx * noiseFreqPx, cy * noiseFreqPx, seed) - 0.5;
        let chip = 0;
        if (distPx > 1e-4) {
          const invD = 1.0 / distPx;
          const ux = dxPx * invD;
          const uy = dyPx * invD;
          const c1 = ux * chipCos1 + uy * chipSin1 - 0.62;
          const c2 = ux * chipCos2 + uy * chipSin2 - 0.68;
          chip = (c1 > 0 ? c1 * 0.34 : 0) + (c2 > 0 ? c2 * 0.28 : 0);
        }

        if (breachRPx > 2.0) {
          const canBreachCell =
            !isNeckGuardedLayer ||
            !this._isProtectedNeckSocket(surf.layerId, cx, cy, neckIntMap);
          if (canBreachCell) {
            const effRPx = breachRPx * (1.0 + fbm * jagAmp * 2.0 + chip);
            if (ellipDistPx < effRPx * 1.22) {
              const norm = ellipDistPx / Math.max(2.0, effRPx);
              const bVal = clamp(1.0 - (norm - 0.74) / 0.36, 0, 1) * (spec.breachStrength ?? 1.0);
              const bByte = clampByte(Math.round(bVal * EXT_BREACH_CAP_BYTE));
              if (bByte > data[idx]) data[idx] = bByte;
            }
          }
        }

        if (internalDelta > 0.01 && internalRPx > 2.0 && prevR >= EXT_BREACH_CAP_BYTE - 18) {
          const effIRPx = internalRPx * (1.0 + fbm * 0.22);
          const normI = ellipDistPx / Math.max(2.0, effIRPx);
          if (normI < 1.0) {
            // C1-smooth cubic bell ((1 - r^2)^2) + asymptotic accumulation so repeated hits deepen
            // the 3D concave bowl smoothly without hard puddle edges or flat 255 plateaus
            const t = 1.0 - normI * normI;
            const fall = t * t;
            const range = 255 - EXT_BREACH_CAP_BYTE;
            const prevNorm = clamp((prevR - EXT_BREACH_CAP_BYTE) / range, 0, 1);
            const gain = clamp(fall * internalDelta * 0.72, 0, 0.85);
            const nextNorm = prevNorm + (1.0 - prevNorm) * gain;
            data[idx] = clampByte(EXT_BREACH_CAP_BYTE + Math.round(nextNorm * range));
          }
        }
        const nextR = data[idx];
        const cellIdx = py * w + px;
        const isOpaqueCell = !staticMask || (staticMask[cellIdx] & 1) !== 0;
        if (prevR < 115 && nextR >= 115) {
          surf.breachPx++;
          if (isOpaqueCell) {
            surf.opaqueBreachPx++;
            if (isTorsoLayer) {
              if (py < surf.chestSplitMaskY) surf.chestBreachPx++;
              else surf.absBreachPx++;
            }
          }
          if (px < surf.bMinX) surf.bMinX = px;
          if (py < surf.bMinY) surf.bMinY = py;
          if (px > surf.bMaxX) surf.bMaxX = px;
          if (py > surf.bMaxY) surf.bMaxY = py;
        }
        if (prevR < 175 && nextR >= 175) {
          surf.wearPx++;
          if (isOpaqueCell) surf.opaqueWearPx++;
        }

        if (scorchRPx > 2.0 && distPx < scorchRPx) {
          const sNoise = 0.82 + (fbm + 0.5) * 0.36;
          const fall = Math.pow(1.0 - distPx / scorchRPx, 1.35) * sNoise;
          const sByte = clampByte(Math.round(fall * (spec.scorchStrength ?? 0.75) * 255));
          data[idx + 2] = clampByte(Math.max(data[idx + 2], sByte));
        }

        if (heatRPx > 2.0 && distPx < heatRPx) {
          const hNorm = distPx / heatRPx;
          const hFall = spec.heatRing
            ? Math.exp(-Math.pow((hNorm - 0.78) * 3.4, 2))
            : Math.pow(1.0 - hNorm, 1.2);
          const hByte = clampByte(Math.round(hFall * (spec.heatStrength ?? 1.0) * 255));
          if (hByte > data[idx + 3]) {
            data[idx + 3] = hByte;
            surf.hasHeat = true;
            if (px < surf.hMinX) surf.hMinX = px;
            if (py < surf.hMinY) surf.hMinY = py;
            if (px > surf.hMaxX) surf.hMaxX = px;
            if (py > surf.hMaxY) surf.hMaxY = py;
          }
        }
      }
    }

    this._markDirtyRect(surf, ix0, iy0, ix1, iy1);

    if (crackRPx > 4.0 && (spec.crackRays || 0) > 0) {
      this._paintSpiderwebCracks(surf, mx, my, crackRPx, spec.crackRays, seed, spec.crackStrength ?? 0.9, scaleX, scaleY);
      const crPadX = Math.ceil(crackRPx * 1.55 * scaleX) + 2;
      const crPadY = Math.ceil(crackRPx * 1.55 * scaleY) + 2;
      this._markDirtyRect(surf, Math.floor(mx - crPadX), Math.floor(my - crPadY), Math.ceil(mx + crPadX), Math.ceil(my + crPadY));
    }

    if (breachRPx > 2.0 && !spec.skipIslandPrune) {
      this._pruneFloatingArmorIslands(surf);
    }
  }

  /**
   * Prebake static exterior opacity (bit 0), internal/protected-neck opacity (bit 1) per surface cell
   * once so `_pruneFloatingArmorIslands` runs with zero per-cell `sampleAlpha` lookups and zero heap allocations.
   */
  _ensureStaticAlphaMask(surf, layer) {
    const extMap = layer?.sampleMap;
    if (!extMap) return null;
    const intMap = layer.internalSampleMap || null;
    const isCutoutPlate =
      layer.isCutoutPlate ??
      (layer.id === "brow_l" || layer.id === "brow_r" || layer.id === "dorsal_fin" || Boolean(layer.def?.breachCutout));
    const isCutoutMode = !layer.internalTexture && Boolean(isCutoutPlate);
    const sig = (extMap ? 1 : 0) | (intMap ? 2 : 0) | (isCutoutMode ? 4 : 0);
    if (surf.staticAlphaMask && surf._staticAlphaSig === sig && surf.staticAlphaMask.length === surf.w * surf.h) {
      return surf.staticAlphaMask;
    }
    const { w, h, texRect } = surf;
    const [rx, ry, rw, rh] = texRect;
    const invW = rw / Math.max(1, w);
    const invH = rh / Math.max(1, h);
    const mask = new Uint8Array(w * h);
    const isTorsoLayer = surf.layerId === "torso_base";
    const isNeckGuardedLayer = isTorsoLayer || surf.layerId === "neck_collar";
    const chestSplitY =
      (this.engine?.manifest?.rigConfig?.hitZoneSplits?.torsoChestNormY ?? 0.405) *
      (this.engine?.canvasHeight || 2336);
    surf.chestSplitMaskY = Math.round(((chestSplitY - ry) / Math.max(1, rh)) * h);
    let opaqueExtPx = 0;
    let opaqueChestPx = 0;
    let opaqueAbsPx = 0;
    for (let my = 0; my < h; my++) {
      const ly = ry + (my + 0.5) * invH;
      const row = my * w;
      for (let mx = 0; mx < w; mx++) {
        const lx = rx + (mx + 0.5) * invW;
        let bits = 0;
        if (this._sampleMapAlpha(extMap, lx, ly) >= 34) {
          bits |= 1;
          opaqueExtPx++;
          if (isTorsoLayer) {
            if (my < surf.chestSplitMaskY) opaqueChestPx++;
            else opaqueAbsPx++;
          }
        }
        const intOpaque = !isCutoutMode && intMap ? this._sampleMapAlpha(intMap, lx, ly) >= 28 : false;
        if (intOpaque || (isNeckGuardedLayer && this._isProtectedNeckSocket(surf.layerId, lx, ly, intMap))) {
          bits |= 2;
        }
        mask[row + mx] = bits;
      }
    }
    surf.staticAlphaMask = mask;
    surf._staticAlphaSig = sig;
    surf.opaqueExtPx = opaqueExtPx;
    surf.opaqueChestPx = opaqueChestPx;
    surf.opaqueAbsPx = opaqueAbsPx;
    return mask;
  }

  /**
   * Detect & break off small disconnected armor shards left floating in empty transparent space
   * plus tiny isolated paint specks inside craters using zero-alloc CSR slices into `_bfsQueueBuf`.
   */
  _pruneFloatingArmorIslands(surf) {
    const layer = this.engine?.layerMap?.get(surf.layerId);
    if (!layer || !layer.sampleMap || !surf?.data) return 0;

    const { data, w, h, texRect } = surf;
    const total = w * h;
    if (total <= 0 || total > 300000) return 0;

    const staticMask = this._ensureStaticAlphaMask(surf, layer);
    if (!staticMask) return 0;

    const isCutoutPlate =
      layer.isCutoutPlate ??
      (layer.id === "brow_l" || layer.id === "brow_r" || layer.id === "dorsal_fin" || Boolean(layer.def?.breachCutout));
    const isCutoutMode = !layer.internalTexture && Boolean(isCutoutPlate);
    const canCutTransparent = Boolean(layer.internalSampleMap) || isCutoutMode;

    if (!this._bfsVisBuf || this._bfsVisBuf.length < total) {
      this._bfsVisBuf = new Uint8Array(total);
      this._bfsSeenBuf = new Uint8Array(total);
      this._bfsQueueBuf = new Int32Array(total);
      this._bfsCompStart = new Int32Array(2048);
      this._bfsCompLen = new Int32Array(2048);
      this._bfsCompSumX = new Float64Array(2048);
      this._bfsCompSumY = new Float64Array(2048);
      this._bfsCompSolid = new Uint8Array(2048);
    }
    const visBuf = this._bfsVisBuf;
    const seenBuf = this._bfsSeenBuf;
    const queue = this._bfsQueueBuf;
    const compStart = this._bfsCompStart;
    const compLen = this._bfsCompLen;
    const compSumX = this._bfsCompSumX;
    const compSumY = this._bfsCompSumY;
    const compSolid = this._bfsCompSolid;
    const maxComps = compStart.length;

    const [rx, ry, rw, rh] = texRect;
    const invW = rw / Math.max(1, w);
    const invH = rh / Math.max(1, h);

    let prunedCount = 0;
    let pMinX = w, pMinY = h, pMaxX = -1, pMaxY = -1;

    // Pass 1: Disconnected visible shards floating in transparent void (where internal texture is empty)
    if (canCutTransparent) {
      for (let i = 0; i < total; i++) {
        const m = staticMask[i];
        visBuf[i] = (m & 1) !== 0 && (data[i * 4] < 120 || (m & 2) !== 0) ? 1 : 0;
      }

      seenBuf.fill(0, 0, total);
      let compCount = 0;
      let qCursor = 0;
      let largestSize = 0;
      let largestIdx = -1;

      for (let i = 0; i < total; i++) {
        if (!visBuf[i] || seenBuf[i]) continue;
        const start = qCursor;
        let head = start;
        let tail = start;
        queue[tail++] = i;
        seenBuf[i] = 1;
        let sumX = 0;
        let sumY = 0;
        let hasSolidInternal = 0;

        while (head < tail) {
          const cur = queue[head++];
          const cx = cur % w;
          const cy = (cur / w) | 0;
          sumX += cx;
          sumY += cy;
          if ((staticMask[cur] & 2) !== 0) hasSolidInternal = 1;

          if (cx > 0 && visBuf[cur - 1] && !seenBuf[cur - 1]) { seenBuf[cur - 1] = 1; queue[tail++] = cur - 1; }
          if (cx + 1 < w && visBuf[cur + 1] && !seenBuf[cur + 1]) { seenBuf[cur + 1] = 1; queue[tail++] = cur + 1; }
          if (cy > 0 && visBuf[cur - w] && !seenBuf[cur - w]) { seenBuf[cur - w] = 1; queue[tail++] = cur - w; }
          if (cy + 1 < h && visBuf[cur + w] && !seenBuf[cur + w]) { seenBuf[cur + w] = 1; queue[tail++] = cur + w; }
        }
        qCursor = tail;
        const len = tail - start;
        if (compCount < maxComps) {
          compStart[compCount] = start;
          compLen[compCount] = len;
          compSumX[compCount] = sumX;
          compSumY[compCount] = sumY;
          compSolid[compCount] = hasSolidInternal;
          if (len > largestSize) {
            largestSize = len;
            largestIdx = compCount;
          }
          compCount++;
        }
      }

      if (compCount > 1) {
        const maxShardCells =
          isCutoutMode && layer.id === "dorsal_fin"
            ? Math.min(48, Math.round(largestSize * 0.14))
            : Math.max(260, Math.round(largestSize * 0.16));
        const vfx = this.engine?.vfx;
        for (let ci = 0; ci < compCount; ci++) {
          if (ci === largestIdx) continue;
          const len = compLen[ci];
          if (len > maxShardCells || compSolid[ci]) continue;
          prunedCount++;
          const start = compStart[ci];
          const end = start + len;

          for (let k = start; k < end; k++) {
            const cur = queue[k];
            const cx = cur % w;
            const cy = (cur / w) | 0;
            const y0 = Math.max(0, cy - 2);
            const y1 = Math.min(h - 1, cy + 2);
            const x0 = Math.max(0, cx - 2);
            const x1 = Math.min(w - 1, cx + 2);
            if (x0 < pMinX) pMinX = x0;
            if (y0 < pMinY) pMinY = y0;
            if (x1 > pMaxX) pMaxX = x1;
            if (y1 > pMaxY) pMaxY = y1;
            for (let ny = y0; ny <= y1; ny++) {
              const nrow = ny * w;
              for (let nx = x0; nx <= x1; nx++) {
                const nIdx = nrow + nx;
                if ((staticMask[nIdx] & 2) !== 0) continue;
                const dIdx = nIdx * 4;
                const prevR = data[dIdx];
                if (prevR < EXT_BREACH_CAP_BYTE) {
                  data[dIdx] = EXT_BREACH_CAP_BYTE;
                  if (prevR < 115) {
                    surf.breachPx++;
                    if ((staticMask[nIdx] & 1) !== 0) {
                      surf.opaqueBreachPx++;
                      if (surf.layerId === "torso_base") {
                        if (ny < surf.chestSplitMaskY) surf.chestBreachPx++;
                        else surf.absBreachPx++;
                      }
                    }
                    if (nx < surf.bMinX) surf.bMinX = nx;
                    if (ny < surf.bMinY) surf.bMinY = ny;
                    if (nx > surf.bMaxX) surf.bMaxX = nx;
                    if (ny > surf.bMaxY) surf.bMaxY = ny;
                  }
                }
                if (nx === cx && ny === cy) {
                  data[dIdx + 1] = 0;
                  data[dIdx + 2] = 0;
                  data[dIdx + 3] = 0;
                }
              }
            }
          }

          if (vfx && len >= 6 && typeof vfx.spawnDamageImpact === "function") {
            const lx = rx + (compSumX[ci] / len + 0.5) * invW;
            const ly = ry + (compSumY[ci] / len + 0.5) * invH;
            const wp = this.engine.transformLayerPoint(surf.layerId, lx, ly);
            vfx.spawnDamageImpact(wp.x, wp.y, {
              tool: "hammer",
              guarded: false,
              didBreach: true,
              isInternalHit: false,
              dirX: wp.x >= (this.engine.canvasWidth || 1752) * 0.5 ? 1 : -1,
            });
          }
        }
      }
    }

    // Pass 2: Prune tiny isolated unbreached exterior paint specks (< 85 mask cells) stranded inside craters
    for (let i = 0; i < total; i++) {
      visBuf[i] = (staticMask[i] & 1) !== 0 && data[i * 4] < 115 ? 1 : 0;
    }
    seenBuf.fill(0, 0, total);
    let extCount = 0;
    let extCursor = 0;
    let extLargest = 0;
    let extLargestIdx = -1;
    for (let i = 0; i < total; i++) {
      if (!visBuf[i] || seenBuf[i]) continue;
      const start = extCursor;
      let head = start;
      let tail = start;
      queue[tail++] = i;
      seenBuf[i] = 1;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % w;
        const cy = (cur / w) | 0;
        if (cx > 0 && visBuf[cur - 1] && !seenBuf[cur - 1]) { seenBuf[cur - 1] = 1; queue[tail++] = cur - 1; }
        if (cx + 1 < w && visBuf[cur + 1] && !seenBuf[cur + 1]) { seenBuf[cur + 1] = 1; queue[tail++] = cur + 1; }
        if (cy > 0 && visBuf[cur - w] && !seenBuf[cur - w]) { seenBuf[cur - w] = 1; queue[tail++] = cur - w; }
        if (cy + 1 < h && visBuf[cur + w] && !seenBuf[cur + w]) { seenBuf[cur + w] = 1; queue[tail++] = cur + w; }
      }
      extCursor = tail;
      const len = tail - start;
      if (extCount < maxComps) {
        compStart[extCount] = start;
        compLen[extCount] = len;
        if (len > extLargest) {
          extLargest = len;
          extLargestIdx = extCount;
        }
        extCount++;
      }
    }
    if (extCount > 1) {
      for (let ci = 0; ci < extCount; ci++) {
        if (ci === extLargestIdx) continue;
        const len = compLen[ci];
        if (len >= 85) continue;
        prunedCount++;
        const start = compStart[ci];
        const end = start + len;
        for (let k = start; k < end; k++) {
          const cur = queue[k];
          const cx = cur % w;
          const cy = (cur / w) | 0;
          if (cx < pMinX) pMinX = cx;
          if (cy < pMinY) pMinY = cy;
          if (cx > pMaxX) pMaxX = cx;
          if (cy > pMaxY) pMaxY = cy;
          const dIdx = cur * 4;
          const prevR = data[dIdx];
          if (prevR < EXT_BREACH_CAP_BYTE) {
            data[dIdx] = EXT_BREACH_CAP_BYTE;
            if (prevR < 115) {
              surf.breachPx++;
              if ((staticMask[cur] & 1) !== 0) {
                surf.opaqueBreachPx++;
                if (surf.layerId === "torso_base") {
                  if (cy < surf.chestSplitMaskY) surf.chestBreachPx++;
                  else surf.absBreachPx++;
                }
              }
              if (cx < surf.bMinX) surf.bMinX = cx;
              if (cy < surf.bMinY) surf.bMinY = cy;
              if (cx > surf.bMaxX) surf.bMaxX = cx;
              if (cy > surf.bMaxY) surf.bMaxY = cy;
            }
          }
        }
      }
    }

    if (prunedCount > 0 && pMinX <= pMaxX) {
      this._markDirtyRect(surf, pMinX, pMinY, pMaxX, pMaxY);
    }
    return prunedCount;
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
    if (
      poseName &&
      poseName !== "normal" &&
      this.engine &&
      typeof this.engine.ensureArmGuardInternalLoaded === "function"
    ) {
      this.engine.ensureArmGuardInternalLoaded(layerId, poseName);
    }
    if (layer?.texRect) {
      surf.texRect = [layer.texRect[0], layer.texRect[1], layer.texRect[2], layer.texRect[3]];
    }
    surf.staticAlphaMask = null;
    surf.data.fill(0);
    if (surf.wear) surf.wear.fill(0);
    surf.hasHeat = false;
    surf.heatCarry = 0;
    surf.hMinX = surf.w;
    surf.hMinY = surf.h;
    surf.hMaxX = -1;
    surf.hMaxY = -1;
    surf.bMinX = surf.w;
    surf.bMinY = surf.h;
    surf.bMaxX = -1;
    surf.bMaxY = -1;
    surf.breachPx = 0;
    surf.wearPx = 0;
    surf.crackPx = 0;
    surf.opaqueBreachPx = 0;
    surf.opaqueWearPx = 0;
    surf.opaqueCrackPx = 0;
    surf.chestBreachPx = 0;
    surf.absBreachPx = 0;
    surf.chestCrackPx = 0;
    surf.absCrackPx = 0;
    let anyBreach = false;
    if (bone && this._armStamps[key].length > 0) {
      for (let i = 0; i < this._armStamps[key].length; i++) {
        const rec = this._armStamps[key][i];
        const pt = unprojectArmSleeveToPoint(bone, rec.t, rec.s);
        if (pt) {
          if (rec.wearDelta > 0) {
            this._addArmorWear(surf, pt.x, pt.y, rec.wearRadiusPx || 64, rec.wearDelta);
          }
          if ((rec.spec?.breachRadiusPx || 0) > 0.5) anyBreach = true;
          this._stampSurface(surf, pt.x, pt.y, {
            ...rec.spec,
            skipIslandPrune: true,
          });
        }
      }
      if (anyBreach) {
        this._pruneFloatingArmorIslands(surf);
      }
    }
    this._markDirtyRect(surf, 0, 0, surf.w - 1, surf.h - 1);
  }

  _recordArmSleeveStamp(layerId, lx, ly, spec, wearDelta = 0, wearRadiusPx = 64) {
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
      wearDelta,
      wearRadiusPx,
      spec: {
        ...spec,
        heatRadiusPx: 0,
        heatStrength: 0,
      },
    });
  }

  resolveTargetLayer(hit) {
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

  getZoneKeyFor(layerId, zone) {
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
    if (layerId === "legs_base" || layerId === "pelvis_base" || layerId === "leg_left" || layerId === "leg_right") {
      return "legs";
    }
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
    if (!this.autoGuard || this.faults.coreOffline || this.faults.headSevered || armShorted || coreTorsoShort) {
      return false;
    }
    if (side === "left" && (this.faults.armLDisabled || this.faults.armLSevered)) return false;
    if (side === "right" && (this.faults.armRDisabled || this.faults.armRSevered)) return false;
    const p = this._armPursuit[side];
    return this._armPoses[side] !== "normal" || (p && p.engage >= 0.38);
  }

  /**
   * Convert a world canvas coordinate `(wx, wy)` into canonical `torso_base` body-local space
   * so threat-zone checks, guard heights (`guard_high/middle/low`), blind guard, and self-aid
   * remain 100% accurate even when Mecha-Shark is tilted (1 leg severed) or slumped 545px down
   * on the floor (both legs severed)!
   */
  _worldToBodyLocal(wx, wy) {
    const torso = this.engine?.layerMap?.get("torso_base");
    if (torso) {
      if (torso.worldMat && typeof this.engine._getInvWorldMat === "function") {
        const inv = this.engine._getInvWorldMat(torso);
        return {
          x: inv[0] * wx + inv[3] * wy + inv[6],
          y: inv[1] * wx + inv[4] * wy + inv[7],
        };
      }
      // Fallback for headless test engines without evaluated worldMat: invert pelvis_base pose directly
      const pelvis = this.engine?.layerMap?.get("pelvis_base");
      if (pelvis?.pose) {
        const tx = pelvis.pose.tx || 0;
        const ty = pelvis.pose.ty || 0;
        const rot = pelvis.pose.rot || 0;
        const pivX = pelvis.pivotPx ? pelvis.pivotPx[0] : (this.engine?.canvasWidth || 1752) * 0.5;
        const pivY = pelvis.pivotPx ? pelvis.pivotPx[1] : (this.engine?.canvasHeight || 2336) * 0.6164;
        const dx = wx - pivX - tx;
        const dy = wy - pivY - ty;
        const c = Math.cos(-rot);
        const s = Math.sin(-rot);
        return {
          x: pivX + dx * c - dy * s,
          y: pivY + dx * s + dy * c,
        };
      }
    }
    return { x: wx, y: wy };
  }

  /**
   * Update active weapon hover position for real-time physical arm pursuit.
   * Converts world cursor coordinates into torso-local body space so slumped/tilted postures
   * guard the exact right height (`guard_high/middle/low`).
   */
  updateThreatPointer(canvasX, canvasY, active) {
    const t = this.threat;
    if (!this.enabled || !active || this.tool === "hand") {
      t.active = false;
      t.visionActive = false;
      return;
    }
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    const bodyPt = this._worldToBodyLocal(canvasX, canvasY);
    t.active = true;
    t.x = bodyPt.x;
    t.y = bodyPt.y;
    t.normX = clamp(bodyPt.x / W, 0, 1);
    t.normY = clamp(bodyPt.y / H, 0, 1);

    const dxCenter = t.normX - 0.5;
    t.side = dxCenter < -0.06 ? -1 : dxCenter > 0.06 ? 1 : 0;
    t.height = t.normY < 0.275 ? "high" : t.normY < 0.435 ? "middle" : "low";

    // Only working optics can see the weapon, and ONLY when aimed directly over Mecha-Shark's body
    // (desktop margins never trigger frantic arm guarding; calm eye-tracking only!)
    const inThreatZone = t.normX >= 0.22 && t.normX <= 0.78 && t.normY >= 0.06 && t.normY <= 0.60;
    const canSee = this.hasWorkingVision();
    t.visionActive = canSee && inThreatZone;
    if (t.visionActive && this.autoGuard) {
      this._lastSeenThreatX = bodyPt.x;
      this._lastSeenThreatY = bodyPt.y;
    }
  }

  /**
   * Solve distortion-free rigid arm rotation pivoted around the collarbone-pauldron seam
   * (`collarAnchor`) plus bounded inward shoulder protraction (covering central chest/abs/sticky
   * bombs without revealing outer shoulder sockets) and subtle vertical shoulder shrug.
   */
  _solveArmRigidGuard(side, poseName, aimX, aimY) {
    const out = this._guardSolveOut;
    const sideCalib = this._guardCalib[side];
    if (!sideCalib) {
      out.rot = 0; out.tx = 0; out.ty = 0;
      return out;
    }
    const cfg = sideCalib[poseName] || sideCalib.normal;
    const sideSign = side === "left" ? 1 : -1;
    const [px, py] = sideCalib.pivot;
    const [ax, ay] = sideCalib.collarAnchor;
    const [sx, sy] = cfg.shield;

    const baseAng = Math.atan2(sy - ay, sx - ax);
    const targetAng = Math.atan2(aimY - ay, aimX - ax);
    const rot = clamp(wrapAngle(targetAng - baseAng), cfg.rotRange[0], cfg.rotRange[1]);

    // Exact rigid pivot compensation around collarbone seam (ax, ay)
    const dx = px - ax;
    const dy = py - ay;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const compTx = dx * c - dy * s - dx;
    const compTy = dx * s + dy * c - dy;

    // Evaluate rotated gauntlet shield anchor so protraction & shrug close remaining center/vertical gap
    const sdx = sx - ax;
    const sdy = sy - ay;
    const rotShieldX = ax + (sdx * c - sdy * s);
    const rotShieldY = ay + (sdx * s + sdy * c);

    // Strictly bounded minimal inward shoulder protraction (<= 12px max, 0px vertical shrug)
    // so the shoulder pauldron NEVER detaches from or exposes torso_base's outer shoulder socket!
    const maxProtract = clamp(cfg.protractMaxPx ?? (poseName === "guard_high" ? 6 : 12), 0, 12);
    const inwardNeed = (rotShieldX - aimX) * sideSign;
    const protractMag = clamp(inwardNeed * 0.35, 0, maxProtract);
    const protractX = -sideSign * protractMag;

    const maxShrug = clamp(cfg.shrugMaxPx ?? 0, 0, 4);
    const shrugY = maxShrug > 0 ? clamp((aimY - rotShieldY) * 0.12, -maxShrug, maxShrug) : 0;

    out.rot = rot;
    out.tx = compTx + protractX;
    out.ty = compTy + shrugY;
    return out;
  }

  _chooseGuardPoseForY(currentPose, aimY, H) {
    const hiCut = H * 0.278; // ~650px on 2336
    const loCut = H * 0.428; // ~1000px on 2336
    const hyst = H * 0.036;  // Wide ~84px hysteresis (168px band) keeps guard steady while switching cleanly onto chest/abs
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

    const target = this.resolveTargetLayer(hit);
    if (!target || this.debris.isSevered(target.layerId)) return null;

    // Entering active combat immediately switches guard from calm rest to crisp combat alertness.
    // Only engage preemptive guard when the struck point is inside the vital guard threat zone
    // (prevents clicking an outer idle arm or leg from briefly flickering `idle -> guard -> idle`!).
    this._combatAlertTimer = COMBAT_ALERT_SEC;
    if (this.hasWorkingVision()) {
      const atkPt = this.engine.transformLayerPoint(target.layerId, target.lx, target.ly);
      const atkBodyPt = this._worldToBodyLocal(atkPt.x, atkPt.y);
      const W = this.engine?.canvasWidth || 1752;
      const H = this.engine?.canvasHeight || 2336;
      const atkNormX = clamp(atkBodyPt.x / W, 0, 1);
      const atkNormY = clamp(atkBodyPt.y / H, 0, 1);
      const inVitalThreatZone =
        atkNormX >= 0.22 && atkNormX <= 0.78 && atkNormY >= 0.06 && atkNormY <= 0.60;
      if (inVitalThreatZone) {
        this._lastSeenThreatX = atkBodyPt.x;
        this._lastSeenThreatY = atkBodyPt.y;
        this._preemptiveHoldTimer = Math.max(this._preemptiveHoldTimer, PREEMPTIVE_HOLD_SEC);
      }
    }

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

    const zoneKey = this.getZoneKeyFor(target.layerId, target.zone);
    const isDragStep = Boolean(opts.isDragStep);
    const preMetrics = opts.preStampMetrics || null;
    const preBreachPx = surf.opaqueBreachPx;
    const preWearPx = surf.opaqueWearPx;

    let prevBreach;
    let isInternalHit;
    let localWear;
    let shouldBreach;
    let didBreach;
    let spec;

    if (preMetrics) {
      prevBreach = preMetrics.prevBreach;
      isInternalHit = preMetrics.isInternalHit;
      localWear = preMetrics.localWear;
      didBreach = preMetrics.didBreach;
      shouldBreach = didBreach || isInternalHit;
      spec = preMetrics.lastSpec || {};
    } else {
      const stepRes = this._applyPrimaryStampStep(surf, target.layerId, target.lx, target.ly, toolDef, dmgType, {
        guarded,
        isDragStep,
        skipPrimaryStamp: Boolean(opts.skipPrimaryStamp),
        recordArmSleeve: !opts.skipPrimaryStamp,
      });
      prevBreach = stepRes.prevBreach;
      isInternalHit = stepRes.isInternalHit;
      localWear = stepRes.localWear;
      shouldBreach = stepRes.shouldBreach;
      didBreach = stepRes.didBreach;
      spec = stepRes.spec;
    }

    const deltaBreachPx = preMetrics
      ? preMetrics.deltaBreachPx
      : Math.max(0, surf.opaqueBreachPx - preBreachPx);
    const deltaWearPx = preMetrics
      ? preMetrics.deltaWearPx
      : Math.max(0, surf.opaqueWearPx - preWearPx);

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
          const passScale = isInternalHit ? 0.95 : 0.60;
          this._stampSurface(headSurf, hlx, hly, {
            ...spec,
            breachRadiusPx: (spec.breachRadiusPx || 0) * passScale,
            crackRadiusPx: (spec.crackRadiusPx || 0) * Math.max(0.70, passScale),
            scorchRadiusPx: (spec.scorchRadiusPx || 0) * Math.max(0.75, passScale),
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

    this._syncZoneIntegrityFromVisual(zoneKey);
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
    let internalHitKind = null;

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

    // 3) Chest Power Core / Engine (intact exterior armor protects it; ~14+ exposed hammer hits to kill!)
    if (target.layerId === "torso_base" && pointInRectPad(target.lx, target.ly, this._componentRects.power_core, 18)) {
      if (isInternalHit || didBreach || toolDef.damageType === "shock") {
        hitSpecificInternal = isInternalHit;
        if (isInternalHit) internalHitKind = "power_core";
        const core = this.components.power_core;
        const coreAmt = isInternalHit
          ? compDmg * 0.72
          : didBreach
          ? compDmg * 0.22
          : toolDef.damageType === "shock"
          ? 0.014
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
          this.faults.coreShutdownConvulseTimer = 0.65;
          this.faults.opticLBroken = true;
          this.faults.opticRBroken = true;
          this.faults.blind = true;
          this.faults.armLDisabled = true;
          this.faults.armRDisabled = true;
          this.faults.jawSlack = Math.max(this.faults.jawSlack, 0.75);
          this.faults.overheatBoost = 2.4;
          this._preemptiveHoldTimer = 0;
          this._blindReaction.pending = false;
          this._blindReaction.active = false;
          this._registerBreachSite("torso_base", target.lx, target.ly, "power_core");
          if (this.engine?.vfx?.spawnCoreShutdownBurst) {
            this.engine.vfx.spawnCoreShutdownBurst(worldPt.x, worldPt.y);
          }
          if (this.dangling?.hasActive()) {
            this.dangling.impulseAll(dirX * 3.4);
          }
          if (rig?.springs?.recoil) {
            rig.springs.recoil.impulse(2.8);
          }
          this.onSfx("dmg_fault", {});
          this.onSfx("dmg_shock", {});
        } else if (didBreach || isInternalHit) {
          this._registerBreachSite("torso_base", target.lx, target.ly, "power_core");
        }
      }
    }

    // 4) Belly Fuel / Oil Tank (heavy armored tank: ~6-7 exposed hammer hits to leak, ~15-16 to rupture)
    if (target.layerId === "torso_base" && pointInRectPad(target.lx, target.ly, this._componentRects.fuel_tank, 18)) {
      if (isInternalHit || didBreach) {
        hitSpecificInternal = isInternalHit;
        if (isInternalHit) internalHitKind = "fuel_tank";
        const tank = this.components.fuel_tank;
        const tankAmt = isInternalHit ? compDmg * 0.62 : compDmg * 0.14;
        tank.hp = clamp(tank.hp - tankAmt, 0, 1);
        if (!tank.leaking && tank.hp <= 0.56 && tank.fuel > 0.01) {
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
          const prevFuel = tank.fuel;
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
          if (prevFuel > 0.02 && this.engine?.vfx?.spawnOilRupture) {
            this.engine.vfx.spawnOilRupture(
              worldPt.x,
              worldPt.y,
              { layerId: "torso_base", lx: target.lx, ly: target.ly },
              prevFuel
            );
          }
          // Dramatic full-tank blowout: dump almost all remaining pressurized fuel at once!
          tank.fuel = Math.min(prevFuel, 0.07);
          this.faults.fuelLevel = tank.fuel;
          if (this.dangling?.hasActive()) {
            this.dangling.impulseAll(dirX * 2.4);
          }
          if (rig?.springs?.recoil) {
            rig.springs.recoil.impulse(2.4);
          }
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
        target.layerId === "arm_left" ||
        target.layerId === "arm_right" ||
        target.layerId === "leg_left" ||
        target.layerId === "leg_right" ||
        target.layerId === "pelvis_base" ||
        target.layerId === "legs_base";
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
        localWear,
        deltaBreachPx,
        deltaWearPx,
      });
      if (newlySeveredPart) {
        this._syncZoneIntegrityFromVisual(zoneKey);
      }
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
          statusPartId === "pelvis_base" ||
          statusPartId === "leg_left" ||
          statusPartId === "leg_right" ||
          statusPartId === "legs_base" ||
          statusPartId === "tail_back"));
    if (isElectronicHit && !this.faults.coreOffline) {
      const scPower = toolDef.shortCircuitPower ?? dmgType.shortCircuitWeight;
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
        if (!hadShort && scPower >= 0.22) {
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

    // Per-part thermal heat buildup & oil-leak fire ignition (flamethrower / sticky bomb / laser / oil spark)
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
        const heatMult = isInternalHit || didBreach ? 1.20 : 0.90;
        const ignited = this.status.addPartHeat(statusPartId, toolDef.heatAdd * heatMult, {
          lx: target.lx,
          ly: target.ly,
        });
        if (ignited) newlyIgnitedFire = true;
      }
    }
    } // end if (!newlySeveredPart)

    // 8) Blindness Delayed Post-Hit Reactive Guard (MDS `reflex-guard.ts` fallback; disabled when headless)
    if (this.autoGuard && !this.hasWorkingVision() && !this.faults.coreOffline && !this.faults.headSevered) {
      if (guarded) {
        // Already physically blocking this struck spot while blind -> keep holding guard here!
        this._blindReaction.active = true;
        this._blindReaction.pending = false;
        this._blindReaction.holdTimer = BLIND_GUARD_HOLD_SEC;
      } else {
        // Unguarded strike while blind -> short latency, THEN belatedly raise arm(s) toward the struck spot (in body-local coords)!
        const blindBodyPt = this._worldToBodyLocal(worldPt.x, worldPt.y);
        this._blindReaction.x = blindBodyPt.x;
        this._blindReaction.y = blindBodyPt.y;
        this._blindReaction.holdTimer = BLIND_GUARD_HOLD_SEC;
        this._blindReaction.pending = true;
        this._blindReaction.delayTimer = BLIND_REACTION_LATENCY_SEC;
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
      if ((isInternalHit || internalHitKind) && !isDragStep && typeof vfx.spawnInternalComponentHit === "function") {
        vfx.spawnInternalComponentHit(
          worldPt.x,
          worldPt.y,
          internalHitKind || "generic",
          dirX,
          { layerId: target.layerId, lx: target.lx, ly: target.ly },
          this.components.fuel_tank.fuel > 0.02
        );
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

    // Only concussive explosions jolt dangling wires directly; normal weapon hits never make wires flinch like arms
    if (this.dangling?.hasActive() && !isDragStep && toolDef.damageType === "explosive") {
      this.dangling.impulseAll(dirX * 2.2);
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
      } else if (newlySeveredPart === "head_base") {
        this.onBubble("head_severed");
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

    const discreteChange =
      !isDragStep ||
      didBreach ||
      newlyDisabledArm ||
      newlyBrokenOptic ||
      newlyBlind ||
      newlyCoreOffline ||
      newlyOilLeak ||
      newlyOilRupture ||
      newlyIgnitedFire ||
      newlySeveredPart ||
      triggeredShortCircuit ||
      this.faults.totalHits === 1;
    if (discreteChange || this._dragSnapshotTimer <= 0) {
      this._dragSnapshotTimer = 0.12;
      this._dragSnapshotDirty = false;
      this.onStateChange(this.getSnapshot());
    } else {
      this._dragSnapshotDirty = true;
    }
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

  /**
   * Shared single-point armor wear + stamp executor used by both `_applyToolDamageAt` and
   * interpolated `applyDragTool` strokes (eliminates duplicated stamp pipelines & pre/post-breach drift).
   */
  _applyPrimaryStampStep(surf, layerId, lx, ly, toolDef, dmgType, opts = {}) {
    const guarded = Boolean(opts.guarded);
    const isDragStep = Boolean(opts.isDragStep);
    const skipPrimaryStamp = Boolean(opts.skipPrimaryStamp);
    const prevBreach = this._sampleBreachAt(layerId, lx, ly);
    const isInternalHit = prevBreach >= EXT_BREACH_CAP * 0.72;
    const armorDmgCfg = toolDef.armorDamage || { normal: 0.34, guarded: 0.18 };
    const armorDelta = guarded ? armorDmgCfg.guarded : armorDmgCfg.normal;
    const armorRadPx = toolDef.armorRadiusPx || 64;
    let localWear = this._sampleArmorWearAt(layerId, lx, ly);
    if (!isInternalHit && !skipPrimaryStamp && armorDelta > 0) {
      localWear = this._addArmorWear(surf, lx, ly, armorRadPx, armorDelta);
    }
    const shouldBreach =
      isInternalHit ||
      Boolean(dmgType?.allowDirectIntactBreach) ||
      localWear >= 0.995;
    const didBreach = shouldBreach && !isInternalHit;

    if (localWear >= 0.28 || shouldBreach || isInternalHit || surf.breachPx > 0 || toolDef.isOrdnance) {
      this._ensureLayerInternalReady(layerId);
    }

    const baseStamp =
      typeof toolDef.buildStamp === "function"
        ? toolDef.buildStamp({ shouldBreach, isInternalHit, guarded, isDragStep, localWear })
        : { ...toolDef.stamp };
    const partInt = this._severIntegrity[layerId];
    const wearBoost = partInt !== undefined && partInt < 0.45 ? 1.28 : 1.0;
    const spec = this._constrainStampForLayer(layerId, surf, toolDef, baseStamp, wearBoost, {
      skipIslandPrune: Boolean(opts.skipIslandPrune),
    });

    if (!skipPrimaryStamp) {
      this._stampSurface(surf, lx, ly, spec);
      if (opts.recordArmSleeve !== false) {
        this._recordArmSleeveStamp(layerId, lx, ly, spec, armorDelta, armorRadPx);
      }
    }
    return { prevBreach, isInternalHit, localWear, shouldBreach, didBreach, spec };
  }

  _evaluatePartSeverance(target, toolDef, dmgType, ctx) {
    const partId = target.layerId;
    const cfg = SEVERABLE_PARTS[partId];
    if (!cfg || this.debris.isSevered(partId)) return null;

    const sevMult = toolDef.severPower ?? dmgType.severMultiplier ?? 0;
    if (sevMult <= 0.01) return null;

    const {
      didBreach,
      isInternalHit,
      isDetonation,
      dirX,
      rig,
      localWear = 0,
      deltaBreachPx = 0,
      deltaWearPx = 0,
    } = ctx;
    const finShockFatigue =
      partId === "dorsal_fin" &&
      (toolDef.damageType === "blunt" || toolDef.damageType === "pierce") &&
      localWear >= 0.45;
    const newlyErodedPx = deltaBreachPx + deltaWearPx * 0.85;
    // Never drain part durability on intact exterior steel with zero breached pixels (including laser flicks);
    // require actual breached/eroded pixels, exposed internal trauma, explosion, or dorsal_fin bolt fatigue.
    if (!isInternalHit && !didBreach && !isDetonation && newlyErodedPx <= 0 && !finShockFatigue) {
      return null;
    }

    const surf = this._surfaces.get(partId);
    const layer = this.engine?.layerMap?.get(partId);
    const refArea = surf ? this._getSurfaceRefArea(surf, layer) : 1200;
    const erodedFracDelta = newlyErodedPx / Math.max(60, refArea);

    let delta = 0;
    if (isDetonation) {
      // Sticky bomb detonation combines concussive shock with actual blasted crater/shard pixel loss
      const baseBlast = (partId === "dorsal_fin" ? 1.35 : isInternalHit ? 0.56 : 0.30) * sevMult * 0.5;
      delta = baseBlast + erodedFracDelta * 2.2 * sevMult;
    } else if (toolDef.damageType === "shear") {
      // Laser cutting couples directly to actual opaque pixels sliced/gouged (+ small floor when actively cutting exposed internals)
      const pixelCut = erodedFracDelta * 2.1 * sevMult;
      const internalFloor = isInternalHit ? 0.022 * sevMult : 0;
      delta = Math.max(pixelCut, internalFloor);
    } else if (partId === "dorsal_fin") {
      // Thin bolt-mounted dorsal fin fractures from heavy kinetic/AP shocks before being chewed into transparent dust
      delta = (isInternalHit || didBreach ? (toolDef.damageType === "pierce" ? 0.34 : 0.24) : (toolDef.damageType === "pierce" ? 0.24 : 0.16)) * sevMult;
    } else {
      // Hammer / Railgun: scale structural loss directly with destroyed exterior/internal pixels plus focused internal shock
      const pixelLoss = erodedFracDelta * 2.1 * sevMult;
      const shockTerm = isInternalHit
        ? (toolDef.damageType === "pierce" ? 0.14 : 0.10) * sevMult
        : didBreach
        ? 0.04 * sevMult
        : 0;
      delta = pixelLoss + shockTerm;
    }

    const scale = Math.max(0.4, cfg.integrityScale || 1.0);
    this._severIntegrity[partId] = clamp((this._severIntegrity[partId] ?? 1.0) - delta / scale, 0, 1);

    let ready = this._severIntegrity[partId] <= 0.001;

    // Visual-damage coupling: prevent intact-looking limbs from snapping off prematurely before visible hull destruction!
    const minVis = cfg.minVisualDamage || 0.12;
    const visDmg = this.getLayerVisualDamage(partId);
    const visReq = isDetonation && partId === "dorsal_fin" ? 0 : (isDetonation ? minVis * 0.55 : minVis);
    if (ready && visDmg < visReq) {
      this._severIntegrity[partId] = Math.max(this._severIntegrity[partId], 0.08);
      ready = false;
    }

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

    if (this.engine && typeof this.engine.ensureDanglingAssetsLoaded === "function") {
      this.engine.ensureDanglingAssetsLoaded();
    }
    this.debris.spawnSeveredPart(partId, this.engine, { dirX });
    this.faults.severedParts[partId] = true;
    this._syncZoneIntegrityFromVisual(cfg.zone);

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
    } else if (partId === "leg_left") {
      this.faults.legLSevered = true;
    } else if (partId === "leg_right") {
      this.faults.legRSevered = true;
    } else if (partId === "head_base") {
      this.faults.headSevered = true;
      this.faults.opticLBroken = true;
      this.faults.opticRBroken = true;
      this.faults.blind = true;
      this.components.optic_l.hp = 0;
      this.components.optic_l.broken = true;
      this.components.optic_r.hp = 0;
      this.components.optic_r.broken = true;
      this.components.jaw_servo.hp = 0;
      this.components.jaw_servo.broken = true;
      this.faults.opticL = 0;
      this.faults.opticR = 0;
      this.faults.jawSlack = 1.0;
      this.threat.visionActive = false;
      this.threat.armLGuard = "none";
      this.threat.armRGuard = "none";
      this._preemptiveHoldTimer = 0;
      this._blindReaction.pending = false;
      this._blindReaction.active = false;
      this.dangling.removeForParent("head_base");
    } else if (partId === "jaw_lower") {
      this.components.jaw_servo.hp = 0;
      this.components.jaw_servo.broken = true;
      this.faults.jawSlack = 1.0;
    }

    // Clear breach sites, status effects, and attached bombs hosted on the severed part (+ any attached children)
    const clearedIds = new Set([partId]);
    if (Array.isArray(cfg.attachedChildren)) {
      for (let i = 0; i < cfg.attachedChildren.length; i++) {
        clearedIds.add(cfg.attachedChildren[i]);
      }
    }
    for (let i = this._breachSites.length - 1; i >= 0; i--) {
      if (clearedIds.has(this._breachSites[i].layerId)) {
        this._breachSites.splice(i, 1);
      }
    }
    for (const cid of clearedIds) {
      this.status.removePartEffects(cid);
      this.ordnance.detachForSeveredPart(cid, dirX);
    }

    // Spawn 3-segment FK dangling wire/hose bundles on major severed joints (+ single strand on jaw)
    this.dangling.spawnForSeveredPart(partId, this.engine, dirX);

    // Expose seared sparking joint socket on the parent body part!
    const parentId =
      cfg.parentId === "pelvis_base" && this.engine?.layerMap && !this.engine.layerMap.has("pelvis_base")
        ? "legs_base"
        : cfg.parentId;
    const [sx, sy] = cfg.socketLocal;
    const parentSurf = this._ensureSurface(parentId);
    const hasBuiltInSocket =
      partId === "leg_left" ||
      partId === "leg_right" ||
      partId === "arm_left" ||
      partId === "arm_right" ||
      partId === "head_base";
    if (parentSurf) {
      this._stampSurface(parentSurf, sx, sy, {
        // Built-in mechanical shoulder/hip sockets stay intact (scorch + cracks + hot rim only; zero hole cutout!)
        breachRadiusPx: hasBuiltInSocket ? 0 : (partId === "dorsal_fin" ? 24 : 44),
        breachStrength: hasBuiltInSocket ? 0 : 1.0,
        internalRadiusPx: hasBuiltInSocket ? 0 : (partId === "dorsal_fin" ? 28 : 48),
        internalDamageDelta: hasBuiltInSocket ? 0 : 0.78,
        crackRadiusPx: hasBuiltInSocket ? 52 : 72,
        crackRays: hasBuiltInSocket ? 4 : 5,
        crackStrength: 0.88,
        scorchRadiusPx: 76,
        scorchStrength: 0.84,
        heatRadiusPx: 50,
        heatStrength: 0.92,
        heatRing: true,
        jaggedness: 0.48,
        seed: ++this._stampSeq,
      });
    }
    this._registerBreachSite(parentId, sx, sy, "socket");

    const sockWorld =
      this.engine && typeof this.engine.transformLayerPoint === "function"
        ? this.engine.transformLayerPoint(parentId, sx, sy)
        : { x: sx, y: sy };
    const vfx = this.engine?.vfx;
    if (vfx) {
      if (typeof vfx.spawnSeveranceBurst === "function") {
        vfx.spawnSeveranceBurst(
          sockWorld.x,
          sockWorld.y,
          cfg.side === "left" ? 1 : cfg.side === "right" ? -1 : dirX,
          { layerId: parentId, lx: sx, ly: sy }
        );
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
        layerId: parentId,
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

  _constrainStampForLayer(layerId, surf, toolDef, baseStamp, wearBoost = 1.0, extraOpts = null) {
    let breachRadiusPx = (baseStamp.breachRadiusPx || 0) * wearBoost;
    let crackRadiusPx = (baseStamp.crackRadiusPx || 0) * (wearBoost > 1 ? 1.22 : 1.0);
    let scorchRadiusPx = (baseStamp.scorchRadiusPx || 0) * (wearBoost > 1 ? 1.18 : 1.0);

    if (layerId === "dorsal_fin") {
      const finMaxBreachPx = 110;
      if (surf.breachPx >= finMaxBreachPx) {
        breachRadiusPx = 0;
      } else if (breachRadiusPx > 0) {
        const finMaxR =
          toolDef.damageType === "shear"
            ? 11
            : toolDef.damageType === "explosive"
            ? 20
            : toolDef.damageType === "pierce"
            ? 15
            : 17;
        const finScale =
          toolDef.damageType === "shear"
            ? 0.48
            : toolDef.damageType === "explosive"
            ? 0.14
            : 0.30;
        breachRadiusPx = Math.min(finMaxR, (baseStamp.breachRadiusPx || 0) * finScale);
      }
      crackRadiusPx = Math.min(crackRadiusPx, 72);
      scorchRadiusPx = Math.min(scorchRadiusPx, 68);
    }

    return {
      ...baseStamp,
      breachRadiusPx,
      breachStrength: breachRadiusPx > 0 ? baseStamp.breachStrength : 0,
      crackRadiusPx,
      scorchRadiusPx,
      seed: ++this._stampSeq,
      ...(extraOpts || {}),
    };
  }

  detonateStickyBomb(item, rig = null) {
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

    // Wide radial blast splash onto adjacent non-severed parts (breach + cracks + scorch + heat)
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
      const dRect = bb ? distToRect(nlx, nly, bb) : Infinity;
      if (dRect <= 310) {
        const prox = clamp(1.0 - dRect / 310, 0.25, 1.0);
        const nSurf = this._ensureSurface(nid);
        if (nSurf) {
          this._stampSurface(nSurf, nlx, nly, {
            breachRadiusPx: dRect <= 170 ? Math.round(74 * prox) : 0,
            breachStrength: dRect <= 170 ? 1.0 : 0,
            internalRadiusPx: dRect <= 170 ? Math.round(78 * prox) : 0,
            internalDamageDelta: dRect <= 170 ? 0.34 * prox : 0,
            crackRadiusPx: Math.round(135 * prox),
            crackRays: 6,
            crackStrength: 0.78 * prox,
            scorchRadiusPx: Math.round(195 * prox),
            scorchStrength: 0.76 * prox,
            heatRadiusPx: Math.round(92 * prox),
            heatStrength: 0.82 * prox,
            heatRing: false,
            seed: ++this._stampSeq,
          });
        }
        this.status.addPartHeat(nid, Math.round(44 * prox), { lx: nlx, ly: nly });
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
    if (toolId === "hand") return null;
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
    if (toolId === "hand") {
      this._dragLast = null;
      return null;
    }
    const toolDef = getDestructionTool(toolId);
    if (!toolDef || (toolDef.mode !== "drag" && toolDef.mode !== "hybrid")) return null;

    const target = this.resolveTargetLayer(hit);
    if (!target || this.debris?.isSevered(target.layerId)) {
      this._dragLast = null;
      return null;
    }

    const prev = this._dragLast && this._dragLast.layerId === target.layerId ? this._dragLast : null;
    const dist = prev ? Math.hypot(target.lx - prev.lx, target.ly - prev.ly) : 999;
    const minStep = toolDef.minStepPx || 16;
    if (dist < minStep) return null;

    // Interpolate smooth seam stamps for continuous cutting beams (`laser`) using the shared step helper,
    // capturing pre-stroke breach & exact opaque pixel deltas so `_applyToolDamageAt` stays 100% consistent.
    let skipPrimaryStamp = false;
    let preStampMetrics = null;
    if (toolDef.interpStepPx > 0 && prev && dist > toolDef.interpStepPx) {
      const surf = this._ensureSurface(target.layerId);
      if (surf) {
        const dmgType = getDamageType(toolDef.damageType);
        const steps = clamp(Math.ceil(dist / toolDef.interpStepPx), 1, toolDef.maxInterpSteps || 10);
        const isGuardedArm =
          (target.layerId === "arm_left" && this._isArmPhysicallyGuarding("left")) ||
          (target.layerId === "arm_right" && this._isArmPhysicallyGuarding("right"));
        const preBreachAtTip = this._sampleBreachAt(target.layerId, target.lx, target.ly);
        const preBreachPx = surf.opaqueBreachPx;
        const preWearPx = surf.opaqueWearPx;
        let anyBreachStamp = false;
        let anyDidBreach = false;
        let anyInternalHit = false;
        let maxLocalWear = 0;
        let lastSpec = null;
        for (let i = 1; i <= steps; i++) {
          const u = i / steps;
          const sx = prev.lx + (target.lx - prev.lx) * u;
          const sy = prev.ly + (target.ly - prev.ly) * u;
          const stepRes = this._applyPrimaryStampStep(surf, target.layerId, sx, sy, toolDef, dmgType, {
            guarded: isGuardedArm,
            isDragStep: true,
            skipIslandPrune: true,
            recordArmSleeve: i % 2 === 0 || i === steps,
          });
          if (stepRes.spec.breachRadiusPx > 2.0) anyBreachStamp = true;
          if (stepRes.didBreach) anyDidBreach = true;
          if (stepRes.isInternalHit) anyInternalHit = true;
          if (stepRes.localWear > maxLocalWear) maxLocalWear = stepRes.localWear;
          lastSpec = stepRes.spec;
        }
        // Run island pruning ONCE after the entire drag interpolation burst instead of per step (up to 10x faster)
        if (anyBreachStamp) {
          this._pruneFloatingArmorIslands(surf);
        }
        skipPrimaryStamp = true;
        preStampMetrics = {
          prevBreach: preBreachAtTip,
          didBreach: anyDidBreach,
          isInternalHit: anyInternalHit,
          localWear: maxLocalWear,
          deltaBreachPx: Math.max(0, surf.opaqueBreachPx - preBreachPx),
          deltaWearPx: Math.max(0, surf.opaqueWearPx - preWearPx),
          lastSpec,
        };
      }
    }

    const prevWorld = prev ? this.engine.transformLayerPoint(prev.layerId, prev.lx, prev.ly) : null;
    const res = this._applyToolDamageAt(hit, rig, {
      ...opts,
      tool: toolId,
      isDragStep: true,
      skipPrimaryStamp,
      preStampMetrics,
      dirX: prev ? Math.sign(target.lx - prev.lx) || 1 : undefined,
      beamFromX: prevWorld?.x,
      beamFromY: prevWorld?.y,
    });

    this._dragLast = { layerId: target.layerId, lx: target.lx, ly: target.ly };
    return res;
  }

  endDragTool() {
    this._dragLast = null;
    if (this._dragSnapshotDirty) {
      this._dragSnapshotDirty = false;
      this.onStateChange(this.getSnapshot());
    }
  }

  _stepArmPursuit(side, safeDt, wantGuard, goalX, goalY, speedScale, riseScale, W, H) {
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

    const effSpeedScale = clamp(speedScale, 0.16, 1.0);
    const effRiseScale = clamp(riseScale, 0.22, 1.0);

    // Snappy hydraulic engage/disengage ramp (calm outside body, fast raise on hover, prompt lower on exit)
    const riseRate = (9.5 - dmgFactor * 3.0) * effRiseScale;
    const fallRate = stunned ? 11.0 : 7.5;
    const targetEng = activeGuard ? 1.0 : 0.0;
    p.engage = clamp(p.engage + (targetEng > p.engage ? riseRate : -fallRate) * safeDt, 0, 1);

    // Chase (goalX, goalY) at finite mechanical servo speed (degrades when damaged / drowsy / 1-eye!).
    // When raising fresh from rest (`normal`), initialize aim directly at the target height so the arm
    // raises straight into `guard_high` / `guard_middle` / `guard_low` without getting stuck in mid-guard.
    if (activeGuard) {
      const clampedGoalX = clamp(goalX, W * 0.16, W * 0.84);
      const clampedGoalY = clamp(goalY, H * 0.09, H * 0.62);
      if (this._armPoses[side] === "normal" && p.engage < 0.22) {
        p.aimX = clampedGoalX;
        p.aimY = clampedGoalY;
      } else {
        const maxSpeed = BASE_GUARD_TRACK_SPEED_PX * (1.0 - dmgFactor * 0.52) * effSpeedScale;
        const dx = clampedGoalX - p.aimX;
        const dy = clampedGoalY - p.aimY;
        const dist = Math.hypot(dx, dy);
        if (dist > 0.5) {
          const step = Math.min(dist, maxSpeed * safeDt);
          p.aimX += (dx / dist) * step;
          p.aimY += (dy / dist) * step;
        }
      }
    }

    // Choose 3-height guard pose based on arm's CURRENT tracked aimY (never teleporting instantly!)
    let desiredPose = "normal";
    if (activeGuard && p.engage >= 0.20) {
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
      const sideCalib = this._guardCalib[side];
      const prevShield = sideCalib?.[prevPose]?.shield || sideCalib?.normal?.shield;
      const nextShield = sideCalib?.[desiredPose]?.shield || sideCalib?.normal?.shield;
      if (prevShield && nextShield) {
        const sdy = prevShield[1] - nextShield[1];
        const sideSign = side === "left" ? 1 : -1;
        // Purely rotational shoulder-locked arrival offset (0px shoulder translation/slip during pose swap!)
        p.swapOffRot = clamp((-sdy / 460) * 0.06 * sideSign, -0.06, 0.06);
      }
      this.engine.setLayerPose(layerId, desiredPose);
      this.setArmGuardPose(side, desiredPose);
      p.poseLockTimer = POSE_SWITCH_COOLDOWN_SEC;
      if (side === "left") this.threat.armLSwapPop = 1.0;
      else this.threat.armRSwapPop = 1.0;
    }

    // Decay pose-swap arrival offset smoothly (~110ms crisp settle, zero alpha ghosting)
    const swapDecay = Math.exp(-16.5 * safeDt);
    p.swapOffRot *= swapDecay;
    if (Math.abs(p.swapOffRot) < 0.0005) p.swapOffRot = 0;

    // Solve clean collarbone-anchored rigid guard rotation + inward shoulder protraction
    let targetRot = 0;
    let targetTx = 0;
    let targetTy = 0;
    if (p.engage > 0.02 && !disabled && !stunned) {
      const solved = this._solveArmRigidGuard(side, this._armPoses[side], p.aimX, p.aimY);
      const w = this._armPoses[side] !== "normal" ? clamp((p.engage - 0.10) / 0.36, 0, 1) : p.engage * 0.78;
      targetRot = solved.rot * w;
      targetTx = solved.tx * w;
      targetTy = solved.ty * w;
    }

    const steerRate = stunned ? 16.0 : 12.0 + effSpeedScale * 6.0;
    const kSteer = 1 - Math.exp(-steerRate * safeDt);
    p.rot += (targetRot - p.rot) * kSteer;
    p.tx += (targetTx - p.tx) * kSteer;
    p.ty += (targetTy - p.ty) * kSteer;

    const finalRot = p.rot + p.swapOffRot;
    const finalTx = p.tx;
    const finalTy = p.ty;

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
      this.threat.armLRot = finalRot;
      this.threat.armLTx = finalTx;
      this.threat.armLTy = finalTy;
      this.threat.armLAimX = p.aimX;
      this.threat.armLAimY = p.aimY;
    } else {
      this.threat.armRGuard = guardName;
      this.threat.armRGuardPose = this._armPoses.right;
      this.threat.armRGuardAmt = p.engage;
      this.threat.armRRot = finalRot;
      this.threat.armRTx = finalTx;
      this.threat.armRTy = finalTy;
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
  _updateSelfAid(safeDt, W, H, statusFlags, isSleeping = false) {
    const sa = this.selfAid;
    sa.plugActive = false;

    const coreTorsoShort = Boolean(statusFlags?.torsoShorted && this.components.power_core.hp < 0.72);
    if (!this.autoGuard || this.faults.coreOffline || this.faults.headSevered || coreTorsoShort || isSleeping) {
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
      const bombBodyPt = this._worldToBodyLocal(bomb.x, bomb.y);
      const prefSide =
        bomb.partId === "arm_left"
          ? "right"
          : bomb.partId === "arm_right"
          ? "left"
          : bombBodyPt.x >= W * 0.5
          ? "left"
          : "right";
      const excludeSelf = bomb.partId === "arm_left" || bomb.partId === "arm_right" ? bomb.partId : null;
      const armSide = this._pickFreeSelfAidArm(prefSide, excludeSelf);
      if (armSide) {
        sa.action = "brush_off";
        sa.armSide = armSide;
        sa.targetPartId = bomb.partId;
        sa.targetX = bombBodyPt.x;
        sa.targetY = bombBodyPt.y;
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
        const fireBodyPt = this._worldToBodyLocal(pt.x, pt.y);
        const prefSide =
          fireInst.partId === "arm_left"
            ? "right"
            : fireInst.partId === "arm_right"
            ? "left"
            : fireBodyPt.x >= W * 0.5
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
          sa.targetX = fireBodyPt.x;
          sa.targetY = fireBodyPt.y;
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
        if (sa.action !== "plug_leak" && this._bubbleCooldown <= 0 && sa.bubbleSentFor !== "plug_leak") {
          sa.bubbleSentFor = "plug_leak";
          this.onBubble("self_aid_plug");
          this._bubbleCooldown = 4.8;
        }
        sa.action = "plug_leak";
        sa.armSide = armSide;
        sa.targetPartId = "torso_base";
        sa.targetX = fx;
        sa.targetY = fy;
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
    if (this._dragSnapshotTimer > 0) this._dragSnapshotTimer = Math.max(0, this._dragSnapshotTimer - safeDt);
    if (this._bubbleCooldown > 0) this._bubbleCooldown = Math.max(0, this._bubbleCooldown - safeDt);
    if (this.faults.opticGlitchTimer > 0) this.faults.opticGlitchTimer = Math.max(0, this.faults.opticGlitchTimer - safeDt);
    if (this.faults.shockTimer > 0) this.faults.shockTimer = Math.max(0, this.faults.shockTimer - safeDt);
    if (this.faults.coreShutdownConvulseTimer > 0) {
      this.faults.coreShutdownConvulseTimer = Math.max(0, this.faults.coreShutdownConvulseTimer - safeDt);
    }
    if (this.faults.coreOffline && this.faults.overheatBoost > 1.15) {
      this.faults.overheatBoost = Math.max(1.15, this.faults.overheatBoost - safeDt * 0.12);
    }
    for (const [k, rem] of this._toolSfxCooldowns) {
      if (rem <= safeDt) this._toolSfxCooldowns.delete(k);
      else this._toolSfxCooldowns.set(k, rem - safeDt);
    }

    // Step 2D severed limb debris (with floor bounce/rest), ballistic ordnance & 3-segment FK dangling cables
    this.debris.update(safeDt, this.engine, this._onDebrisSfx, this._onDebrisExpired);
    this.ordnance.update(safeDt, this, rig);
    this.dangling.update(safeDt, this.engine);
    if (this._combatAlertTimer > 0) this._combatAlertTimer = Math.max(0, this._combatAlertTimer - safeDt);

    // Step MDS per-part status effects (`short_circuit`, `fire`, `oil_leak`) independently per part!
    const statusFlags = this.status.update(safeDt);
    this.faults.partStatus = statusFlags;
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
    let riseScaleL = 1.0;
    let riseScaleR = 1.0;
    let blindGuardActive = false;

    const agentState = rig?.stateName || "idle";
    const isSleeping = agentState === "sleeping";
    const isDrowsy = agentState === "drowsy";
    const canSee = this.hasWorkingVision();

    if (isSleeping) {
      // Sleeping: zero hover guard reaction (first hit lands unguarded and startles awake into idle)
      this._preemptiveHoldTimer = 0;
      this._aimDwellTimer = 0;
      this._combatAlertTimer = 0;
      this._stateGuardHesitation = 0;
      this._blindSideHesitation.left = 0;
      this._blindSideHesitation.right = 0;
      this._blindSideHesitation.seeing = 0;
      this._blindReaction.pending = false;
      this._blindReaction.active = false;
      t.visionActive = false;
    } else if (this.autoGuard && !this.faults.coreOffline && !this.faults.headSevered) {
      if (canSee) {
        // Working optics: calm aim-dwell ignores casual cursor pass-throughs, then raises deliberate boxing guard!
        this._blindReaction.pending = false;
        this._blindReaction.active = false;
        const dwellReq = this._combatAlertTimer > 0 ? ALERT_AIM_DWELL_SEC : CALM_AIM_DWELL_SEC;
        if (t.visionActive) {
          this._aimDwellTimer += safeDt;
          this._lastSeenThreatX = t.x;
          this._lastSeenThreatY = t.y;
          if (this._aimDwellTimer >= dwellReq) {
            this._preemptiveHoldTimer = PREEMPTIVE_HOLD_SEC;
          }
        } else {
          this._aimDwellTimer = Math.max(0, this._aimDwellTimer - safeDt * 2.8);
          if (this._preemptiveHoldTimer > 0) {
            // If cursor moved clearly below guardable height (e.g. down to feet), drop guard promptly
            if (t.active && t.normY > 0.70) {
              this._preemptiveHoldTimer = 0;
            } else {
              this._preemptiveHoldTimer = Math.max(0, this._preemptiveHoldTimer - safeDt);
            }
          }
        }

        if (this._preemptiveHoldTimer > 0) {
          goalX = this._lastSeenThreatX;
          goalY = this._lastSeenThreatY;
          const goalNormX = goalX / W;

          // Rapid threat feints (> 210px jump) partially re-trigger hesitation for drowsy / 1-eye vision
          const goalJump = Math.hypot(goalX - this._lastHesitationX, goalY - this._lastHesitationY);
          if (goalJump > 210) {
            this._lastHesitationX = goalX;
            this._lastHesitationY = goalY;
            if (isDrowsy) {
              this._stateGuardHesitation = Math.min(this._stateGuardHesitation, DROWSY_GUARD_HESITATION_SEC * 0.45);
            }
          }

          // 1-eye degraded peripheral vision on the destroyed eye's side + mild depth lag on seeing side
          const leftEyeDeadOnly = this.faults.opticLBroken && !this.faults.opticRBroken; // viewer's RIGHT is blind side
          const rightEyeDeadOnly = this.faults.opticRBroken && !this.faults.opticLBroken; // viewer's LEFT is blind side
          const oneEyeDead = leftEyeDeadOnly || rightEyeDeadOnly;
          const onDeadLeftSide = leftEyeDeadOnly && goalNormX > 0.50;
          const onDeadRightSide = rightEyeDeadOnly && goalNormX < 0.50;

          let opticReady = true;
          if (onDeadLeftSide) {
            if (goalJump > 180) {
              this._blindSideHesitation.left = Math.min(
                this._blindSideHesitation.left,
                ONE_EYE_BLIND_SIDE_HESITATION_SEC * 0.35
              );
            }
            this._blindSideHesitation.left += safeDt;
            this._blindSideHesitation.right = 0;
            this._blindSideHesitation.seeing = 0;
            if (this._blindSideHesitation.left >= ONE_EYE_BLIND_SIDE_HESITATION_SEC) {
              speedScaleL *= 0.34;
              speedScaleR *= 0.44;
              riseScaleL *= 0.52;
              riseScaleR *= 0.62;
            } else {
              opticReady = false;
            }
          } else if (onDeadRightSide) {
            if (goalJump > 180) {
              this._blindSideHesitation.right = Math.min(
                this._blindSideHesitation.right,
                ONE_EYE_BLIND_SIDE_HESITATION_SEC * 0.35
              );
            }
            this._blindSideHesitation.right += safeDt;
            this._blindSideHesitation.left = 0;
            this._blindSideHesitation.seeing = 0;
            if (this._blindSideHesitation.right >= ONE_EYE_BLIND_SIDE_HESITATION_SEC) {
              speedScaleR *= 0.34;
              speedScaleL *= 0.44;
              riseScaleR *= 0.52;
              riseScaleL *= 0.62;
            } else {
              opticReady = false;
            }
          } else if (oneEyeDead) {
            this._blindSideHesitation.left = 0;
            this._blindSideHesitation.right = 0;
            this._blindSideHesitation.seeing += safeDt;
            if (this._blindSideHesitation.seeing >= ONE_EYE_SEEING_SIDE_HESITATION_SEC) {
              speedScaleL *= 0.76;
              speedScaleR *= 0.76;
              riseScaleL *= 0.82;
              riseScaleR *= 0.82;
            } else {
              opticReady = false;
            }
          } else {
            this._blindSideHesitation.left = 0;
            this._blindSideHesitation.right = 0;
            this._blindSideHesitation.seeing = 0;
          }

          // Drowsy state: strongly delayed groggy realization & sluggish arm pursuit
          let stateReady = true;
          if (isDrowsy) {
            this._stateGuardHesitation += safeDt;
            if (this._stateGuardHesitation >= DROWSY_GUARD_HESITATION_SEC) {
              speedScaleL *= DROWSY_GUARD_SPEED_SCALE;
              speedScaleR *= DROWSY_GUARD_SPEED_SCALE;
              riseScaleL *= 0.38;
              riseScaleR *= 0.38;
            } else {
              stateReady = false;
            }
          } else {
            this._stateGuardHesitation = 0;
          }

          guardGoalActive = opticReady && stateReady;
        } else {
          this._blindSideHesitation.left = 0;
          this._blindSideHesitation.right = 0;
          this._blindSideHesitation.seeing = 0;
          this._stateGuardHesitation = 0;
        }
      } else {
        // Completely blind (both eyes destroyed): ZERO preemptive reaction; belatedly guard last struck spot after latency!
        this._preemptiveHoldTimer = 0;
        this._stateGuardHesitation = 0;
        const br = this._blindReaction;
        if (br.pending) {
          br.delayTimer -= safeDt * (isDrowsy ? 0.55 : 1.0);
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
            const drowsyMul = isDrowsy ? DROWSY_GUARD_SPEED_SCALE : 1.0;
            speedScaleL = 0.58 * drowsyMul;
            speedScaleR = 0.58 * drowsyMul;
            riseScaleL = 0.70 * (isDrowsy ? 0.45 : 1.0);
            riseScaleR = 0.70 * (isDrowsy ? 0.45 : 1.0);
          }
        }
      }
    }

    t.blindGuardActive = blindGuardActive;
    t.blindReactionPending = this._blindReaction.pending;
    t.blindTargetX = this._blindReaction.x;
    t.blindTargetY = this._blindReaction.y;

    // Decide which intact arm(s) engage the current guard target (dual-arm center boxing shell; solo arm compensates!)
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
        // Calibrated dual-arm spacing so both gauntlets meet snugly right over the centerline x=876
        const sep = gNormY < 0.28 ? 24 : gNormY < 0.43 ? 62 : 54;
        goalLX = goalX + sep;
        goalRX = goalX - sep;
      }
    }

    // Autonomous MDS Self-Aid (`brush_off`, `pat_fire`, `plug_leak`) takes control of a free intact arm
    const sa = this._updateSelfAid(safeDt, W, H, statusFlags, isSleeping);
    if (sa.action !== "none" && sa.armSide) {
      const saY = clamp(sa.targetY, H * 0.12, H * 0.58);
      if (sa.armSide === "left") {
        wantL = true;
        goalLX = sa.targetX;
        goalLY = saY;
        speedScaleL = Math.max(speedScaleL, sa.action === "brush_off" ? 1.0 : 0.85);
        riseScaleL = Math.max(riseScaleL, sa.action === "brush_off" ? 1.0 : 0.85);
      } else {
        wantR = true;
        goalRX = sa.targetX;
        goalRY = saY;
        speedScaleR = Math.max(speedScaleR, sa.action === "brush_off" ? 1.0 : 0.85);
        riseScaleR = Math.max(riseScaleR, sa.action === "brush_off" ? 1.0 : 0.85);
      }
    }

    this._stepArmPursuit("left", safeDt, wantL, goalLX, goalLY, speedScaleL, riseScaleL, W, H);
    this._stepArmPursuit("right", safeDt, wantR, goalRX, goalRY, speedScaleR, riseScaleR, W, H);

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
    if (tank.leaking) {
      if (tank.fuel > 0.001) {
        const drainRate = (0.010 + (1.0 - tank.hp) * 0.022) * plugScale;
        tank.fuel = Math.max(0, tank.fuel - drainRate * safeDt);
        this.faults.fuelLevel = tank.fuel;
      }
      if (tank.fuel <= 0.001) {
        tank.fuel = 0;
        this.faults.fuelLevel = 0;
        tank.leaking = false;
        this.faults.oilLeakActive = false;
      }
    }

    // 3. Cool down glowing molten thermal pixels (alpha channel) cleanly — framerate-independent & dirty-rect scoped
    const heatDelta = safeDt * 125;
    for (const surf of this._surfaces.values()) {
      if (!surf.hasHeat || !surf.data) continue;
      surf.heatCarry = (surf.heatCarry || 0) + heatDelta;
      const coolDrop = Math.floor(surf.heatCarry);
      if (coolDrop < 1) continue;
      surf.heatCarry -= coolDrop;

      const data = surf.data;
      const w = surf.w;
      const h = surf.h;
      const x0 = surf.hMinX <= surf.hMaxX ? clamp(surf.hMinX, 0, w - 1) : 0;
      const y0 = surf.hMinY <= surf.hMaxY ? clamp(surf.hMinY, 0, h - 1) : 0;
      const x1 = surf.hMinX <= surf.hMaxX ? clamp(surf.hMaxX, 0, w - 1) : w - 1;
      const y1 = surf.hMinY <= surf.hMaxY ? clamp(surf.hMaxY, 0, h - 1) : h - 1;

      let anyHot = false;
      let nextMinX = w;
      let nextMinY = h;
      let nextMaxX = -1;
      let nextMaxY = -1;
      let chgMinX = w;
      let chgMinY = h;
      let chgMaxX = -1;
      let chgMaxY = -1;

      for (let py = y0; py <= y1; py++) {
        let idx = (py * w + x0) * 4 + 3;
        for (let px = x0; px <= x1; px++, idx += 4) {
          const v = data[idx];
          if (v > 0) {
            const nv = v > coolDrop ? v - coolDrop : 0;
            data[idx] = nv;
            if (px < chgMinX) chgMinX = px;
            if (py < chgMinY) chgMinY = py;
            if (px > chgMaxX) chgMaxX = px;
            if (py > chgMaxY) chgMaxY = py;
            if (nv > 0) {
              anyHot = true;
              if (px < nextMinX) nextMinX = px;
              if (py < nextMinY) nextMinY = py;
              if (px > nextMaxX) nextMaxX = px;
              if (py > nextMaxY) nextMaxY = py;
            }
          }
        }
      }
      if (chgMinX <= chgMaxX) {
        this._markDirtyRect(surf, chgMinX, chgMinY, chgMaxX, chgMaxY);
      }
      surf.hasHeat = anyHot;
      if (anyHot) {
        surf.hMinX = nextMinX;
        surf.hMinY = nextMinY;
        surf.hMaxX = nextMaxX;
        surf.hMaxY = nextMaxY;
      } else {
        surf.heatCarry = 0;
        surf.hMinX = w;
        surf.hMinY = h;
        surf.hMaxX = -1;
        surf.hMaxY = -1;
      }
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
        // Unified cel-shaded metaball oil streams & armor-clinging rivulets (belly fuel tank vs sockets vs limbs)
        const oilRate =
          isFuelTank && tank.leaking && tank.fuel > 0
            ? (9.0 + (1.0 - tank.hp) * 9.0) * plugScale
            : isSocket
            ? 1.4
            : isHydraulic
            ? 0.65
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
          const oilAnchor = this._tmpOilAnchor;
          oilAnchor.layerId = b.layerId;
          oilAnchor.lx = b.lx;
          oilAnchor.ly = b.ly;
          if (isFuelTank && typeof vfx.spawnFuelLeak === "function") {
            vfx.spawnFuelLeak(worldPt.x, worldPt.y, inten, tank.ruptured, oilAnchor);
          } else {
            vfx.spawnBreachLeak(worldPt.x, worldPt.y, "oil", inten * 0.85, oilAnchor);
          }
        }
      }
    }
  }
}
