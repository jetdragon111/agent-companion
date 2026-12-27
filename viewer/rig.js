/**
 * rig.js — Procedural animation, 2.5D head parallax, anti-side-eye gaze/blink,
 * jaw speech cadence, 9-state expressions (`idle`, `drowsy`, `sleeping`, `thinking`,
 * `working`, `waiting`, `responding`, `done`, `error`), full-suit black-musculature
 * soft-body physics, time-based rest & overheat tiers, and hidden `overload` / `happiness` meters.
 */

export const FIXED_PHYSICS_DT = 1 / 120;
const MAX_FIXED_SUBSTEPS = 10;

function createMulberry32(seed) {
  let a = seed >>> 0;
  return function nextRand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Spring {
  constructor(stiffness = 30, damping = 5, mass = 1) {
    this.k = stiffness;
    this.c = damping;
    this.m = mass;
    this.x = 0;
    this.v = 0;
  }

  stepFixed(target, h = FIXED_PHYSICS_DT, strength = 1.0) {
    const k = this.k * (0.4 + 0.6 * strength);
    const c = this.c * (0.55 + 0.45 * strength);
    const f = -k * (this.x - target) - c * this.v;
    const a = f / this.m;
    this.v += a * h;
    this.x += this.v * h;
    return this.x;
  }

  impulse(dv) {
    this.v += dv;
  }
}

function reactionChannelEnv(elapsed, delay, ramp, fadeOut) {
  if (elapsed <= delay) return 0;
  return smoothstep(delay, delay + ramp, elapsed) * fadeOut;
}

function smoothAudioBand(cur, tgt, kUp, kDn) {
  return lerp(cur, tgt, tgt > cur ? kUp : kDn);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Exact CPU mirror of the GLSL `torso_breath` vertex deformation (including chestPuff)
 * so child joints (`arm_left`, `arm_right`, `neck_collar`) stay welded with zero seam.
 */
export function evalTorsoDeformInto(px, py, torsoLayer, breath, lean, chestPuff = 0, out) {
  const pad = 16;
  const bb = torsoLayer.def.bbox;
  const canvasH = torsoLayer.canvasHeight || 2336;
  const y0 = Math.max(0, bb[1] - pad);
  const y1 = Math.min(canvasH, bb[3] + pad);
  const fracY = clamp((py - y0) / Math.max(1, y1 - y0), 0, 1);

  const upperW = smoothstep(0.84, 0.14, fracY);
  const midChest = Math.sin(clamp((0.84 - fracY) / 0.84, 0, 1) * Math.PI);
  const pivX = torsoLayer.pivotPx[0];
  const pivY = torsoLayer.pivotPx[1];

  out[0] =
    (px - pivX) * ((breath * 0.011 + chestPuff * 0.014) * midChest) +
    Math.sin(lean) * (pivY - py) * upperW;
  out[1] =
    -(breath * 9.0 + chestPuff * 10.0) * upperW +
    (1.0 - Math.cos(lean)) * (pivY - py) * 0.35 * upperW;
  return out;
}

export function evalTorsoDeform(px, py, torsoLayer, breath, lean, chestPuff = 0) {
  return evalTorsoDeformInto(px, py, torsoLayer, breath, lean, chestPuff, [0, 0]);
}

// Per-zone interaction tuning for hidden `overload` & `happiness` meters (realistic, gradual buildup)
const ZONE_EFFECTS = {
  head_pat:   { overload: -4.5, happiness: +6.5 },
  fin_pat:    { overload: -3.2, happiness: +4.8 },
  head:       { overload: +0.8, happiness: +2.0 },
  dorsal_fin: { overload: +1.8, happiness: -0.6 },
  horns:      { overload: +1.2, happiness: +0.4 },
  wing_left:  { overload: +1.0, happiness: +1.2 },
  wing_right: { overload: +1.0, happiness: +1.2 },
  neck:       { overload: +2.6, happiness: -1.0 },
  chest:      { overload: +1.4, happiness: +0.8 },
  abs:        { overload: +1.8, happiness:  0.0 },
  arm_left:   { overload: +0.8, happiness: +0.8 },
  arm_right:  { overload: +0.8, happiness: +0.8 },
  hand_left:  { overload: +0.3, happiness: +1.2 },
  hand_right: { overload: +0.3, happiness: +1.2 },
  pelvis:     { overload: +5.5, happiness: -5.0 },
  thighs:     { overload: +3.4, happiness: -2.6 },
  feet:       { overload: +0.4, happiness: -0.3 },
  tail:       { overload: +3.2, happiness: -1.8 },
};

// Approximate normalized center of each soft-muscle zone for natural cushion-poke rebound
const ZONE_CENTERS = {
  neck:      [0.50, 0.21],
  chest:     [0.50, 0.31],
  abs:       [0.50, 0.47],
  pelvis:    [0.50, 0.62],
  thighs:    [0.50, 0.69],
  arm_left:  [0.78, 0.37],
  arm_right: [0.22, 0.37],
};

export class MechaSharkRig {
  constructor(engine, manifest, opts = {}) {
    this.engine = engine;
    this.manifest = manifest;
    this.rigConfig = manifest.rigConfig || {};
    const feat = this.rigConfig.features || {};
    this.softMuscleEnabled = feat.softMuscle !== false;
    this.softMuscleScale = typeof feat.softMuscleScale === "number" ? feat.softMuscleScale : 1.0;
    this.allowClosedJaw = Boolean(feat.allowClosedJaw);
    this.eyelidSquintFloor = Number(this.rigConfig.eyelidSquintFloor) || 0.0;
    this.idleEyelidBase = Number(this.rigConfig.idleEyelidBase) || 0.0;
    this.legExtendPx = Number(this.rigConfig.legExtendPx) || 0.0;
    const layerIds = new Set((manifest.layers || []).map((l) => l.id));
    this._hasDorsalFin = layerIds.has("dorsal_fin");
    this._hasHorns = layerIds.has("horns");
    this._hasWings = layerIds.has("wing_left") || layerIds.has("wing_right");
    const ms = this.rigConfig.motionScale || {};
    this.motionScale = {
      armSwing: ms.armSwingScale ?? 1.0,
      armLag: ms.armLagScale ?? 1.0,
      hipSway: ms.hipSwayScale ?? 1.0,
      crouch: ms.crouchScale ?? 1.0,
      torsoLean: ms.torsoLeanScale ?? 1.0,
      autoLook: ms.autoLookScale ?? 1.0,
      gazeHoldSec: ms.gazeHoldSec ?? 2.2,
      browMaxDownPx: ms.browMaxDownPx ?? 6.0,
      browRot: ms.browRotScale ?? 1.0,
      browLidPressPx: ms.browLidPressPx ?? 0.0,
      browLOuterDropPx: clamp(Number(ms.browLOuterDropPx) || 0.0, 0.0, 14.0),
      browROuterDropPx: clamp(Number(ms.browROuterDropPx) || 0.0, 0.0, 14.0),
    };
    this.onSfx = typeof opts.onSfx === "function" ? opts.onSfx : () => {};
    this.onAutoStateChange = typeof opts.onAutoStateChange === "function" ? opts.onAutoStateChange : null;
    this.destruction = null;

    this.time = 0;
    this.breathPhase = 0;
    this.tailPhase = 0;
    this.stateName = "idle";
    this.stateTime = 0;
    this._physAccum = 0;
    this._deterministicSeed = null;
    this._rng = null;
    if (opts.seed !== undefined && opts.seed !== null) {
      this.setDeterministicSeed(opts.seed);
    }

    // Smoothly interpolated state palette & parameters
    const init = manifest.states.idle;
    this.curState = {
      eyeColor: [...init.eyeColor],
      eyeIntensity: init.eyeIntensity,
      eyePulseSpeed: init.eyePulseSpeed,
      eyePulseAmp: init.eyePulseAmp,
      breathSpeed: init.breathSpeed,
      breathAmp: init.breathAmp,
      browAngle: init.browAngle,
      browOffsetY: init.browOffsetY,
      jawTarget: init.jawTarget,
      tailWagSpeed: init.tailWagSpeed,
      tailWagAmp: init.tailWagAmp,
      headTiltBias: init.headTiltBias,
    };

    // Balanced anti-side-eye gaze tracking (distance falloff + glance-and-return + tanh soft-clamp)
    this.rawPointerX = 0;
    this.rawPointerY = 0;
    this.pointerDistNorm = 0;
    this.pointerActive = false;
    this.gazeAttention = 0;   // 1 on movement, decays back to 0 after ~2s of stillness/far cursor
    this.gazeStillTimer = 99;
    this._lastPtrX = 0;
    this._lastPtrY = 0;

    // Blink scheduler
    this.blinkValue = 0;
    this.blinkTimer = 2.6;
    this.blinkPhase = -1; // >=0 while blinking
    this.blinkDuration = 0.17;
    this.pendingDoubleBlink = false;

    // Time-based companion behaviors
    this.idleElapsed = 0;        // Seconds spent in idle (ignores mouse move; 300s -> drowsy)
    this.sleepyFactor = 0;       // 0..1 smooth drowsiness blend
    this.cumulativeWorkSec = 0;  // Combined thinking + working time (600s -> Tier 1, 1800s -> Tier 2)
    this.overheatTier = 0;       // 0=none, 1=mild, 2=medium, 3=error-only strongest
    this.overheatVfxScale = 1.0; // 1.0 for work/error overheat; 0.5 for body-interaction overload
    this.blushFactor = 0;        // 0..1 subtle cheek blush when overload rises from body interaction

    // Hidden internal meters (NOT displayed in UI)
    this._overload = 0;          // 0..100
    this._overloadHoldTimer = 0; // Brief post-touch hold before rapid natural cooldown
    this._happiness = 25;        // 0..100

    // Transient expression reaction overlay (from touch/poke/pet/wake-up)
    this.reaction = {
      timer: 0,
      duration: 0.6,
      elapsed: 0,
      browDelta: 0,
      browAsym: 0,
      squintDelta: 0,
      gazeX: 0,
      gazeY: 0,
      jawBump: 0,
      kind: null,
    };
    this._smoothAutoLookX = 0;
    this._smoothAutoLookY = 0;
    this._patSfxCooldown = 0;
    this._rubSfxCooldown = 0;
    this._workSfxPlayedInTurn = false;
    this._respondingSfxCooldown = 0;

    // Smoothly interpolated posture offsets (prevents abrupt head/body snaps on state changes)
    this._smoothNodY = 0;
    this._smoothCrouch = 0;
    this._smoothArmLiftY = 0;
    this._smoothFinLiftY = 0;
    this._smoothSmileArch = 0;
    // Independent L/R leg severance balance & gravity floor-slump physics
    this._slumpY = 0;
    this._slumpVy = 0;
    this._slumpX = 0;
    this._slumpRot = 0;
    this._blastShakeTimer = 0;

    // Torso finite-difference kinematics for reverse acceleration inertia injection (P2-5)
    this._prevTorsoX = 0;
    this._prevTorsoY = 0;
    this._prevTorsoVx = 0;
    this._prevTorsoVy = 0;
    this._smoothTorsoAx = 0;
    this._smoothTorsoAy = 0;
    this._torsoKinInit = false;

    // External speech amplitude & 0-MB text-driven pseudo-viseme driver (P2-7)
    this.externalAudioAmp = null;
    this.speechViseme = { jaw: 0, width: 0, timer: 0 };

    // Phase 7-2: WASAPI Loopback rhythm-only audio reactivity (default OFF; never moves jaw)
    this.audioReactiveEnabled = false;
    this.audioSensitivity = 1.0;
    this.audioEnergy = { bass: 0, mid: 0, high: 0, beat: 0, rhythm: 0, tempoHz: 0.9, timer: 0 };
    this._smoothAudioBass = 0;
    this._smoothAudioMid = 0;
    this._smoothAudioHigh = 0;
    this._smoothAudioBeat = 0;
    this._smoothAudioRhythm = 0;
    this._smoothAudioTempoHz = 0.9;
    this._smoothMusicPresence = 0;
    this._smoothAudioGroove = 0;
    this._audioGroovePhase = 0;
    this._audioTailBob = 0;
    this._audioBeatCooldown = 0;
    this._audioBeatSign = 1;
    this._musicWakeTimer = 0;

    // Retreat peek posture & landing crouch spring state
    this.retreatPeek = { active: false, edge: "right", blend: 0 };

    // Cached direct layer references (eliminates Map.get() string lookups every frame)
    const initLm = this.engine.layerMap;
    this._layers = {
      legs: initLm?.get("legs_base") || null,
      pelvis: initLm?.get("pelvis_base") || null,
      legL: initLm?.get("leg_left") || null,
      legR: initLm?.get("leg_right") || null,
      tail: initLm?.get("tail_back") || null,
      torso: initLm?.get("torso_base") || null,
      wingL: initLm?.get("wing_left") || null,
      wingR: initLm?.get("wing_right") || null,
      armL: initLm?.get("arm_left") || null,
      armR: initLm?.get("arm_right") || null,
      neck: initLm?.get("neck_collar") || null,
      head: initLm?.get("head_base") || null,
      fin: initLm?.get("dorsal_fin") || null,
      horns: initLm?.get("horns") || null,
      mouth: initLm?.get("mouth_inner") || null,
      jaw: initLm?.get("jaw_lower") || null,
      scleraL: initLm?.get("eye_sclera_l") || null,
      scleraR: initLm?.get("eye_sclera_r") || null,
      irisL: initLm?.get("eye_iris_l") || null,
      irisR: initLm?.get("eye_iris_r") || null,
      lidL: initLm?.get("eyelid_l") || null,
      lidR: initLm?.get("eyelid_r") || null,
      browL: initLm?.get("brow_l") || null,
      browR: initLm?.get("brow_r") || null,
    };

    // Manual override controls from Test UI (null = automatic)
    this.overrides = {
      gazeX: null,
      gazeY: null,
      blink: null,
      jaw: null,
      brow: null,
      headTilt: null,
      physicsStrength: 1.0,
      eyeGlow: 1.0,
    };

    // 2nd-order spring-damper oscillators (skeleton + full-suit black synthetic musculature)
    const getPhys = (id, dk, dc, dm) => {
      const def = manifest.layers.find((l) => l.id === id)?.physics;
      return new Spring(def?.stiffness ?? dk, def?.damping ?? dc, def?.mass ?? dm);
    };

    const tailSeg0 = getPhys("tail_back", 26, 4.0, 1.1);
    const jawSpring = new Spring(140, 15.5, 1.0);
    jawSpring.x = init.jawTarget || 0;
    this.springs = {
      headX: new Spring(46, 9.2, 1.0),
      headY: new Spring(46, 9.2, 1.0),
      headTilt: new Spring(42, 8.2, 1.0),
      dorsalFin: getPhys("dorsal_fin", 65, 7.5, 0.7),
      horns: getPhys("horns", 150, 20.0, 0.75),
      wingL: getPhys("wing_left", 26, 4.8, 1.25),
      wingR: getPhys("wing_right", 26, 4.8, 1.25),
      wingFold: new Spring(18, 5.2, 1.0),
      tailSeg0,
      tailSeg1: new Spring(22, 3.4, 1.05),
      tailSeg2: new Spring(18, 2.9, 0.95),
      armL: getPhys("arm_left", 32, 5.2, 1.0),
      armR: getPhys("arm_right", 32, 5.2, 1.0),
      jaw: jawSpring,
      mouthWidth: new Spring(110, 14.0, 1.0),
      cornerLift: new Spring(65, 10.5, 1.0),
      recoil: new Spring(95, 7.5, 1.0),
      landingCrouch: new Spring(165, 14.5, 1.0),
      chestPuff: new Spring(38, 6.4, 1.0),

      // Full-suit black synthetic musculature oscillators (independent L/R chest & thighs)
      neckSoftX: new Spring(105, 8.2, 0.8),
      neckSoftY: new Spring(105, 8.2, 0.8),
      chestLSoftX: new Spring(82, 6.2, 1.0),
      chestLSoftY: new Spring(76, 5.8, 1.0),
      chestRSoftX: new Spring(80, 6.0, 1.02),
      chestRSoftY: new Spring(74, 5.6, 1.02),
      absSoftX: new Spring(90, 6.8, 0.95),
      absSoftY: new Spring(84, 6.4, 0.95),
      armLSoftX: new Spring(95, 7.2, 0.85),
      armLSoftY: new Spring(95, 7.2, 0.85),
      armRSoftX: new Spring(95, 7.2, 0.85),
      armRSoftY: new Spring(95, 7.2, 0.85),
      pelvisSoftX: new Spring(88, 6.4, 1.0),
      pelvisSoftY: new Spring(82, 6.0, 1.0),
      thighLSoftX: new Spring(84, 6.4, 1.0),
      thighLSoftY: new Spring(80, 6.2, 1.0),
      thighRSoftX: new Spring(82, 6.2, 1.02),
      thighRSoftY: new Spring(78, 6.0, 1.02),
    };

    // Per-layer localized elastic poke springs (for pinpoint touch jiggle)
    this.pokeSprings = {};
    for (const id of ["torso_base", "legs_base", "pelvis_base", "leg_left", "leg_right", "arm_left", "arm_right", "neck_collar"]) {
      this.pokeSprings[id] = {
        sx: new Spring(125, 7.2, 0.85),
        sy: new Spring(125, 7.2, 0.85),
        fracX: 0.5,
        fracY: 0.5,
      };
    }
    this._pokeList = Object.values(this.pokeSprings);
    this._torsoDefOut = [0, 0];
    this._vfxCtx = {
      state: "idle",
      overheatTier: 0,
      overheatScale: 1.0,
      sleepy: 0,
      happiness: 25,
    };

    // Actual rendered pose-delta motion tracker for LTPO-style adaptive 120 fps boost
    this._motionInit = false;
    this._motionEnv = 0;
    this._motionHigh = false;
    this._mpTail0 = 0;
    this._mpTail1 = 0;
    this._mpTail2 = 0;
    this._mpHeadX = 0;
    this._mpHeadY = 0;
    this._mpHeadTilt = 0;
    this._mpIrisX = 0;
    this._mpIrisY = 0;
    this._mpJaw = 0;
    this._mpArmL = 0;
    this._mpArmR = 0;
    this._mpWingL = 0;
    this._mpWingR = 0;
    this._mpHipX = 0;
    this._mpCrouchY = 0;
    this._mpSoftSum = 0;
  }

  setDeterministicSeed(seed) {
    if (seed === null || seed === undefined) {
      this._deterministicSeed = null;
      this._rng = null;
      return null;
    }
    this._deterministicSeed = seed >>> 0;
    this._rng = createMulberry32(this._deterministicSeed);
    return this._deterministicSeed;
  }

  _writePokeImpulse(dst, id, physStr) {
    const ps = this.softMuscleEnabled ? this.pokeSprings[id] : null;
    if (!ps) {
      dst[0] = 0; dst[1] = 0; dst[2] = 0.5; dst[3] = 0.5;
      return;
    }
    dst[0] = clamp(ps.sx.x * physStr * this.softMuscleScale, -15, 15);
    dst[1] = clamp(ps.sy.x * physStr * this.softMuscleScale, -15, 15);
    dst[2] = ps.fracX;
    dst[3] = ps.fracY;
  }

  _rand() {
    return this._rng ? this._rng() : Math.random();
  }

  _impulseChest(ix, iy, normX = null) {
    if (normX === null) {
      this.springs.chestLSoftX.impulse(ix);
      this.springs.chestLSoftY.impulse(iy);
      this.springs.chestRSoftX.impulse(ix);
      this.springs.chestRSoftY.impulse(iy);
    } else if (normX >= 0.5) {
      this.springs.chestLSoftX.impulse(ix);
      this.springs.chestLSoftY.impulse(iy);
      this.springs.chestRSoftX.impulse(ix * 0.22);
      this.springs.chestRSoftY.impulse(iy * 0.22);
    } else {
      this.springs.chestRSoftX.impulse(ix);
      this.springs.chestRSoftY.impulse(iy);
      this.springs.chestLSoftX.impulse(ix * 0.22);
      this.springs.chestLSoftY.impulse(iy * 0.22);
    }
  }

  _impulseThigh(ix, iy, normX = null) {
    if (normX === null) {
      this.springs.thighLSoftX.impulse(ix);
      this.springs.thighLSoftY.impulse(iy);
      this.springs.thighRSoftX.impulse(ix);
      this.springs.thighRSoftY.impulse(iy);
    } else if (normX >= 0.5) {
      this.springs.thighLSoftX.impulse(ix);
      this.springs.thighLSoftY.impulse(iy);
      this.springs.thighRSoftX.impulse(ix * 0.22);
      this.springs.thighRSoftY.impulse(iy * 0.22);
    } else {
      this.springs.thighRSoftX.impulse(ix);
      this.springs.thighRSoftY.impulse(iy);
      this.springs.thighLSoftX.impulse(ix * 0.22);
      this.springs.thighLSoftY.impulse(iy * 0.22);
    }
  }

  _impulseTail(dv) {
    this.springs.tailSeg0.impulse(dv * 0.55);
    this.springs.tailSeg1.impulse(dv * 0.32);
    this.springs.tailSeg2.impulse(dv * 0.20);
  }

  /**
   * 0-MB text-driven pseudo-viseme driver: maps Korean Hangul vowels (jungseong) & English vowels
   * to mouth opening (`jaw`) and horizontal width (`width` in [-0.08, +0.07]) during bubble reveal.
   */
  pushSpeechTextChar(ch) {
    if (!ch || typeof ch !== "string") return;
    const c = ch[0];
    const code = c.charCodeAt(0);
    let jaw = 0.36;
    let width = 0.0;

    if (code >= 0xac00 && code <= 0xd7a3) {
      // Hangul syllable jungseong index (0..20):
      // 0:ㅏ 1:ㅐ 2:ㅑ 3:ㅒ 4:ㅓ 5:ㅔ 6:ㅕ 7:ㅖ 8:ㅗ 9:ㅘ 10:ㅙ 11:ㅚ 12:ㅛ 13:ㅜ 14:ㅝ 15:ㅞ 16:ㅟ 17:ㅠ 18:ㅡ 19:ㅢ 20:ㅣ
      const jung = Math.floor(((code - 0xac00) % 588) / 28);
      if (jung === 0 || jung === 1 || jung === 2 || jung === 3) {
        jaw = 0.88;
        width = 0.025;
      } else if (jung === 4 || jung === 6 || jung === 10 || jung === 15) {
        jaw = 0.72;
        width = -0.025;
      } else if (jung === 8 || jung === 9 || jung === 12 || jung === 13 || jung === 14 || jung === 17) {
        jaw = 0.60;
        width = -0.075;
      } else if (jung === 5 || jung === 7 || jung === 11 || jung === 16 || jung === 19 || jung === 20) {
        jaw = 0.42;
        width = 0.065;
      } else if (jung === 18) {
        jaw = 0.24;
        width = 0.035;
      }
    } else if (/\s|[.,!?;:~…]/.test(c)) {
      jaw = 0.08;
      width = 0.0;
    } else {
      const lc = c.toLowerCase();
      if (lc === "a") {
        jaw = 0.88;
        width = 0.025;
      } else if (lc === "e") {
        jaw = 0.56;
        width = 0.055;
      } else if (lc === "i" || lc === "y") {
        jaw = 0.40;
        width = 0.068;
      } else if (lc === "o") {
        jaw = 0.68;
        width = -0.070;
      } else if (lc === "u") {
        jaw = 0.50;
        width = -0.078;
      }
    }

    this.speechViseme.jaw = jaw;
    this.speechViseme.width = width;
    this.speechViseme.timer = 0.24;
  }

  /**
   * Receive 3-band system audio energy + periodicity confidence & calm visual tempo from WASAPI loopback.
   * - Rhythmic music (`rhythm` high): calm tempo-locked half-bar upper-body sway, passive head follow tilt,
   *   beat-paired tail bob, dorsal fin perk, and eye glow pulse.
   * - Speech / non-periodic audio (`rhythm` low): calm attentive listening (subtle eye glow & tiny tilt only).
   * - Strictly leaves jaw untouched.
   */
  setAudioBands(bass = 0, mid = 0, high = 0, beat = 0, rhythm = 0, tempoHz = 0.9) {
    const b = clamp(Number(bass) || 0, 0, 1);
    const m = clamp(Number(mid) || 0, 0, 1);
    const h = clamp(Number(high) || 0, 0, 1);
    const bt = clamp(Number(beat) || 0, 0, 1);
    const r = clamp(Number(rhythm) || 0, 0, 1);
    const thz = clamp(Number(tempoHz) || 0.9, 0.42, 1.20);
    this.audioEnergy.bass = b;
    this.audioEnergy.mid = m;
    this.audioEnergy.high = h;
    this.audioEnergy.beat = bt;
    this.audioEnergy.rhythm = r;
    this.audioEnergy.tempoHz = thz;
    this.audioEnergy.timer = b + m + h + bt > 0.005 ? 0.35 : 0;

    const allowed =
      this.audioReactiveEnabled &&
      this.stateName !== "sleeping" &&
      this.stateName !== "error";
    if (allowed && r > 0.35 && bt > 0.36 && this._audioBeatCooldown <= 0) {
      const stateScale = this.stateName === "drowsy" || this.stateName === "thinking" ? 0.4 : 1.0;
      const sens = clamp(this.audioSensitivity, 0, 1.5) * 1.5 * stateScale;
      const sign = this._audioBeatSign;
      this._audioBeatSign = -sign;
      this._audioBeatCooldown = 0.38;
      // Gentle dorsal fin / wingtip perk on rhythmic musical beats only
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(bt * r * 0.14 * sens * sign);
      if (this._hasWings) {
        this.springs.wingL.impulse(-bt * r * 0.16 * sens);
        this.springs.wingR.impulse(-bt * r * 0.16 * sens);
      }
    }
  }

  _wakeFromDrowsy(triggerStartle = true, transitionToIdle = true, prevState = this.stateName, playSfx = true) {
    const wasResting = prevState === "sleeping" || prevState === "drowsy";
    const wasSleepy = this.sleepyFactor > 0.25 || wasResting;
    this.idleElapsed = 0;
    if (wasResting && transitionToIdle) {
      this.stateName = "idle";
      this.stateTime = 0;
      this.onAutoStateChange?.("idle");
    }
    if (wasSleepy && triggerStartle) {
      this.sleepyFactor = 0;
      this.blinkPhase = -1;
      this.blinkValue = 0;
      this.springs.recoil.impulse(-2.2);
      this.springs.headY.impulse(-0.95);
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(0.85);
      if (this._hasWings) {
        this.springs.wingL.impulse(-0.36);
        this.springs.wingR.impulse(-0.36);
      }
      if (this.softMuscleEnabled) this._impulseChest(0, -52);
      this._setReaction("startle", 0.75, { browDelta: -0.45, squintDelta: -0.2, jawBump: 0.22 });
      if (playSfx) {
        this.onSfx("touch_startle", { happiness: this._happiness });
      }
      return true;
    }
    return false;
  }

  _setReaction(kind, duration, opts = {}) {
    const keepElapsed = this.reaction.timer > 0 && this.reaction.kind === kind;
    this.reaction = {
      timer: duration,
      duration,
      elapsed: keepElapsed ? this.reaction.elapsed : 0,
      kind,
      browDelta: opts.browDelta ?? 0,
      browAsym: opts.browAsym ?? 0,
      squintDelta: opts.squintDelta ?? 0,
      gazeX: opts.gazeX ?? 0,
      gazeY: opts.gazeY ?? 0,
      jawBump: opts.jawBump ?? 0,
    };
  }

  _applyMeterDelta(key, scale = 1.0) {
    const eff = ZONE_EFFECTS[key];
    if (!eff) return;
    const dOver = eff.overload * scale;
    this._overload = clamp(this._overload + dOver, 0, 100);
    if (dOver > 0) {
      this._overloadHoldTimer = Math.max(this._overloadHoldTimer, 1.4);
    }
    this._happiness = clamp(this._happiness + eff.happiness * scale, 0, 100);
  }

  setDestructionController(ctrl) {
    this.destruction = ctrl || null;
  }

  /**
   * Public helper to wake companion from `drowsy` (or both `drowsy` and `sleeping`)
   * on realistic interactions, retreat/peek motions, music detection, or visual edits.
   */
  wakeFromSleep(opts = {}) {
    const startle = Boolean(opts.startle);
    const playSfx = Boolean(opts.playSfx);
    const onlyIfDrowsy = Boolean(opts.onlyIfDrowsy);
    if (this.destruction?.enabled && this.destruction.faults?.coreOffline) return false;
    if (onlyIfDrowsy && this.stateName === "sleeping") return false;
    if (this.stateName === "drowsy" || this.stateName === "sleeping") {
      this._wakeFromDrowsy(startle, true, this.stateName, playSfx);
      return true;
    }
    this.idleElapsed = 0;
    return false;
  }

  /**
   * Toggle inquisitive edge-peeking posture (inward head tilt, subtle lean, inward gaze).
   */
  setRetreatPeek(active, edge = "right") {
    const wasActive = this.retreatPeek.active;
    this.retreatPeek.active = Boolean(active);
    this.retreatPeek.edge = edge === "left" ? "left" : "right";
    if (this.retreatPeek.active && !wasActive) {
      const inward = this.retreatPeek.edge === "left" ? 1 : -1;
      this.springs.headY.impulse(-0.28);
      this.springs.headTilt.impulse(inward * 0.22);
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(inward * 0.35);
      if (this._hasWings) {
        this.springs.wingL.impulse(-0.18);
        this.springs.wingR.impulse(-0.18);
      }
    }
  }

  /**
   * Inject crisp landing deceleration impulses into existing 120 Hz springs when hopping out
   * from a retreated monitor edge (zero new art assets; works on both Mecha-Shark and Quasar).
   */
  triggerHopLanding(edge = "right", strength = 1.0) {
    if (this.destruction?.enabled && this.destruction.faults?.coreOffline) return;
    const dmgFaults = this.destruction?.enabled ? this.destruction.faults : null;
    const legLSev = Boolean(dmgFaults?.legLSevered || dmgFaults?.severedParts?.leg_left);
    const legRSev = Boolean(dmgFaults?.legRSevered || dmgFaults?.severedParts?.leg_right);
    // Legless companion glides in horizontally with zero landing jump/crouch/dust/thud
    if (legLSev && legRSev) return;
    const oneLegged = legLSev !== legRSev;
    const s = clamp(Number(strength) || 1.0, 0.3, 1.4);
    const inward = edge === "left" ? 1 : -1;
    // Heavy mecha knee/hip impact compression & rebound + downward torso momentum settle
    this.springs.landingCrouch.impulse((oneLegged ? 520 : 640) * s);
    this.springs.headY.impulse(0.96 * s);
    this.springs.headTilt.impulse(inward * 0.34 * s);
    this.springs.chestPuff.impulse(-0.48 * s);
    // Secondary follow-through across limbs, tail, fin/horns, and Quasar wings
    this._impulseTail(inward * 1.18 * s);
    this.springs.armL.impulse(-0.38 * s);
    this.springs.armR.impulse(0.38 * s);
    if (this._hasDorsalFin) this.springs.dorsalFin.impulse(inward * 0.64 * s);
    if (this._hasHorns) this.springs.horns.impulse(inward * 0.25 * s);
    if (this._hasWings) {
      this.springs.wingL.impulse(-0.62 * s);
      this.springs.wingR.impulse(-0.62 * s);
    }
    if (this.softMuscleEnabled) {
      this._impulseChest(inward * 28 * s, 76 * s);
      this.springs.absSoftY.impulse(54 * s);
      this.springs.pelvisSoftY.impulse(42 * s);
    }
    if (this.engine?.vfx) {
      const footContact = typeof this.engine.getLandingFootContact === "function"
        ? this.engine.getLandingFootContact()
        : null;
      if (footContact && typeof this.engine.vfx.burstLandingDust === "function") {
        this.engine.vfx.burstLandingDust(footContact, inward, s);
      } else if (
        typeof this.engine.getVisibleFloorY === "function" &&
        typeof this.engine.vfx.burstUpperLandingImpact === "function"
      ) {
        // Upper Body / Face Focus fallback: emit rising bottom-edge landing draft when feet are cropped off-screen
        this.engine.vfx.burstUpperLandingImpact(this.engine.getVisibleFloorY(), inward, s);
      }
    }
    this.onSfx("retreat_land", { happiness: this._happiness });
  }

  /**
   * High-impact mechanical recoil, directional flinch, and fault reactions for Destruction Mode.
   * Never runs when Destruction Mode is OFF.
   */
  handleDamageImpact(ev) {
    if (!ev) return;
    if (this.stateName === "sleeping" || (this.stateName === "drowsy" && !ev.guarded)) {
      this._wakeFromDrowsy(true, true, this.stateName, false);
    }
    const W = this.engine?.canvasWidth || 1752;
    const H = this.engine?.canvasHeight || 2336;
    const nx = clamp((ev.worldX ?? W * 0.5) / W, 0, 1);
    const ny = clamp((ev.worldY ?? H * 0.4) / H, 0, 1);
    const sideSign = nx >= 0.5 ? 1 : -1;
    const isExplosive = ev.tool === "sticky_bomb";
    const isHeavy = isExplosive || ev.tool === "hammer" || ev.tool === "railgun";
    const isShock = ev.tool === "shock";
    const isContinuous = Boolean(ev.continuous);
    const isPowerOff = Boolean(this.destruction?.faults?.coreOffline);
    const isHeadless = Boolean(this.destruction?.faults?.headSevered);
    const isDeadChassis = isPowerOff || isHeadless;

    const baseMult = isContinuous ? 0.24 : (isExplosive ? 1.55 : ev.isInternalHit ? 1.35 : ev.didBreach ? 1.18 : 1.0);
    // Powered-off / decapitated chassis still reacts with subtle heavy-metal inertia;
    // electric shock jolts dead actuators noticeably more than kinetic hits while staying strictly bounded.
    const toolMult = isShock ? (isDeadChassis ? 0.62 : 0.46) : 1.0;
    const deadMult = isPowerOff
      ? (isExplosive ? 0.58 : isShock ? 0.90 : 0.38)
      : isHeadless
      ? (isExplosive ? 0.62 : isShock ? 0.94 : 0.44)
      : 1.0;
    const mult = baseMult * toolMult * deadMult;
    this._recoilLeanDir = -sideSign;

    if (isExplosive) {
      this._blastShakeTimer = Math.max(this._blastShakeTimer, isDeadChassis ? 0.20 : 0.30);
    }

    // Velocity-bounded spring impulse helper so rapid shock/hammer bursts NEVER spin arms 360° or destabilize springs!
    const boundedImpulse = (spring, dv, maxAbsV) => {
      spring.v = clamp(spring.v + dv, -maxAbsV, maxAbsV);
    };

    // Directional recoil & bounded spring impulses (dampened dead-metal thud when coreOffline/headless; extra electrical jolt on shock)
    const recoilGain = ev.guarded
      ? 1.5
      : isExplosive
      ? 4.6
      : isShock && isDeadChassis
      ? 3.2
      : isHeavy
      ? 2.8
      : 1.1;
    boundedImpulse(
      this.springs.recoil,
      recoilGain * mult,
      isExplosive ? 7.8 : 5.5
    );
    if (!isHeadless) {
      boundedImpulse(this.springs.headX, -sideSign * (ev.zone === "head" ? 3.2 : 1.6) * mult, 5.2);
      boundedImpulse(this.springs.headY, (ny < 0.3 ? -1.4 : 1.1) * mult, 3.8);
      boundedImpulse(this.springs.headTilt, -sideSign * (ev.zone === "head" ? 0.72 : 0.38) * mult, 1.4);
      if (this._hasDorsalFin) boundedImpulse(this.springs.dorsalFin, -sideSign * 0.62 * mult, 1.4);
    }
    // Powered-off or decapitated chassis: tail stays dead-limp on torso/limb hits (only shifts subtly if tail itself or explosion!)
    const tailScale = isDeadChassis ? (ev.layerId === "tail_back" ? 0.45 : isExplosive ? 0.28 : 0.0) : 1.0;
    if (tailScale > 0.01) {
      this._impulseTail(clamp(-sideSign * (isExplosive ? 1.35 : 0.85) * mult * tailScale, -1.6, 1.6));
    }
    if (this._hasWings) {
      boundedImpulse(this.springs.wingL, -0.40 * mult, 1.2);
      boundedImpulse(this.springs.wingR, -0.40 * mult, 1.2);
    }

    if (ev.guarded) {
      if (ev.guardSide === "left") boundedImpulse(this.springs.armL, -0.42 * mult, 1.6);
      else if (ev.guardSide === "right") boundedImpulse(this.springs.armR, 0.42 * mult, 1.6);
    } else if (ev.zone === "arm_left") {
      boundedImpulse(this.springs.armL, -(isDeadChassis && isShock ? 0.74 : 0.62) * mult, isDeadChassis ? 1.45 : 1.8);
    } else if (ev.zone === "arm_right") {
      boundedImpulse(this.springs.armR, (isDeadChassis && isShock ? 0.74 : 0.62) * mult, isDeadChassis ? 1.45 : 1.8);
    } else {
      const armSideMult = isExplosive
        ? 0.52
        : isDeadChassis
        ? (isShock ? 0.42 : 0.22)
        : 0.24;
      const armMaxV = isDeadChassis ? 1.2 : 1.6;
      boundedImpulse(this.springs.armL, -armSideMult * mult, armMaxV);
      boundedImpulse(this.springs.armR, armSideMult * mult, armMaxV);
    }

    if (this.softMuscleEnabled && !isContinuous) {
      const softHitScale = isExplosive ? 1.45 : 1.0;
      this._impulseChest(-sideSign * 36 * mult * softHitScale, 48 * mult * softHitScale);
      this.springs.absSoftY.impulse(38 * mult * softHitScale);
      const poke = this.pokeSprings[ev.layerId];
      if (poke) {
        poke.fracX = clamp(ev.fracX ?? 0.5, 0.05, 0.95);
        poke.fracY = clamp(ev.fracY ?? 0.5, 0.05, 0.95);
        poke.sx.impulse(clamp(-sideSign * 125 * mult * softHitScale, -200, 200));
        poke.sy.impulse(clamp(82 * mult * softHitScale, -160, 160));
      }
    }

    // Facial flinch / shock reaction (skip lively expressions once power core is offline or head is severed)
    if (isDeadChassis) return;
    const glanceX = clamp((nx - 0.5) * 1.6, -0.8, 0.8);
    const glanceY = clamp((ny - 0.35) * 1.2, -0.5, 0.6);
    if (!isContinuous || this.reaction.timer < 0.14) {
      const dur = ev.isInternalHit ? 0.95 : ev.guarded ? 0.55 : 0.72;
      this._setReaction(ev.guarded ? "guard_block" : "damage_hit", dur, {
        browDelta: ev.isInternalHit ? 0.78 : ev.guarded ? 0.62 : 0.68,
        browAsym: sideSign * 0.34,
        squintDelta: ev.blind ? 0.0 : (ev.isInternalHit || isShock ? 0.52 : 0.34),
        gazeX: glanceX,
        gazeY: glanceY,
        jawBump: ev.isInternalHit || isShock ? 0.42 : ev.guarded ? 0.08 : 0.24,
      });
    }
  }

  setState(name, opts = {}) {
    if (!this.manifest.states[name]) return;
    const prev = this.stateName;
    const changed = name !== prev;

    if (!changed && !opts.forceEffects) {
      this._computeOverheatAndBlush();
      return;
    }

    this.stateName = name;
    this.stateTime = 0;

    // Powered-off chassis (`coreOffline`) silently records real agent state for Repair recovery
    // without twitching, playing state SFX, or emitting state sparkles/error bursts!
    if (this.destruction?.enabled && this.destruction.faults?.coreOffline) {
      return;
    }

    if (name !== "idle" && name !== "drowsy" && name !== "sleeping") {
      const hasOwnAlertSfx = name === "error" || name === "done" || name === "waiting";
      this._wakeFromDrowsy(
        prev === "idle" || prev === "drowsy" || prev === "sleeping",
        false,
        prev,
        !hasOwnAlertSfx
      );
    } else if (name === "drowsy") {
      this.idleElapsed =
        prev === "sleeping" || this.idleElapsed >= 600
          ? 300
          : Math.max(this.idleElapsed, 300);
      this.cumulativeWorkSec = 0;
      this._overload = 0;
    } else if (name === "sleeping") {
      this.idleElapsed = Math.max(this.idleElapsed, 600);
      this.cumulativeWorkSec = 0;
      this._overload = 0;
    } else if (name === "idle" && (prev === "drowsy" || prev === "sleeping")) {
      this.idleElapsed = 0;
      this.sleepyFactor = 0;
    }

    if (
      name === "idle" ||
      name === "drowsy" ||
      name === "sleeping" ||
      name === "done" ||
      name === "waiting" ||
      name === "error"
    ) {
      this._workSfxPlayedInTurn = false;
    }

    // Tactile entry impulses, VFX bursts & SFX cues
    if (name === "error") {
      this.springs.recoil.impulse(3.2);
      this.springs.headTilt.impulse(-0.72);
      if (this._hasWings) {
        this.springs.wingL.impulse(-0.55);
        this.springs.wingR.impulse(-0.55);
      }
      if (this.softMuscleEnabled) {
        this._impulseChest(0, 70);
        this.springs.absSoftY.impulse(55);
        this.springs.pelvisSoftY.impulse(42);
      }
      this.engine.vfx?.burstErrorFault();
      this.onSfx("state_error", { happiness: this._happiness });
    } else if (name === "done") {
      this._impulseTail(1.0);
      this.springs.chestPuff.impulse(0.85);
      if (this.softMuscleEnabled) this._impulseChest(0, -24);
      this.springs.armL.impulse(-0.18);
      this.springs.armR.impulse(0.18);
      if (this._hasWings) {
        this.springs.wingL.impulse(-0.46);
        this.springs.wingR.impulse(-0.46);
      }
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(0.55);
      this._happiness = clamp(this._happiness + 6, 0, 100);
      this._overload = clamp(this._overload - 8, 0, 100);
      this.cumulativeWorkSec = Math.max(0, this.cumulativeWorkSec - 45);
      this.engine.vfx?.burstDoneSparkles(24);
      this.onSfx("state_done", { happiness: this._happiness });
    } else if (name === "waiting") {
      this.springs.headTilt.impulse(0.32);
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(0.52);
      if (this._hasWings) {
        this.springs.wingL.impulse(-0.22);
        this.springs.wingR.impulse(-0.22);
      }
      this.springs.headY.impulse(-0.18);
      this._impulseTail(0.45);
      this.engine.vfx?.burstWaitingPrompt(8);
      this.onSfx("state_waiting", { happiness: this._happiness });
    } else if (name === "working") {
      if (opts.forceEffects || !this._workSfxPlayedInTurn) {
        this._workSfxPlayedInTurn = true;
        this.onSfx("state_working", { happiness: this._happiness });
      }
    } else if (name === "thinking") {
      if (opts.forceEffects || !this._workSfxPlayedInTurn) {
        this._workSfxPlayedInTurn = true;
        this.onSfx("state_thinking", { happiness: this._happiness });
      }
    } else if (name === "responding") {
      if (opts.forceEffects || this._respondingSfxCooldown <= 0) {
        this._respondingSfxCooldown = 6.0;
        this.onSfx("state_responding", { happiness: this._happiness });
      }
    }
    this._computeOverheatAndBlush();
  }

  /**
   * Local viewport pointer update (normalized -1..1).
   * Uses distance falloff + glance-and-return decay + tanh soft-clamp so the shark
   * never stays awkwardly cross-eyed/pinned sideways in a desktop corner.
   */
  setPointerNormalized(nx, ny, distNorm = null) {
    const cx = clamp(nx, -2.5, 2.5);
    const cy = clamp(ny, -2.5, 2.5);
    const move = Math.hypot(cx - this._lastPtrX, cy - this._lastPtrY);
    this._lastPtrX = cx;
    this._lastPtrY = cy;
    this.rawPointerX = cx;
    this.rawPointerY = cy;
    this.pointerDistNorm = distNorm !== null ? distNorm : Math.hypot(cx, cy);
    this.pointerActive = true;

    if (move > 0.008 && this.pointerDistNorm <= 1.75) {
      const distGain = 1.0 / (1.0 + Math.pow(Math.max(0, this.pointerDistNorm - 0.55) * 0.65, 2));
      this.gazeAttention = clamp(this.gazeAttention + Math.min(1.0, move * 5.0) * distGain, 0, 1);
      this.gazeStillTimer = 0;
      return this.stateName !== "sleeping";
    }
    return false;
  }

  /**
   * Future Tauri v2 global cursor feed: screen-relative delta from widget center.
   */
  setGlobalPointer(dxNorm, dyNorm, distPx = 0) {
    const distNorm = distPx / 520.0;
    return this.setPointerNormalized(dxNorm, dyNorm, distNorm);
  }

  /**
   * Compute a natural push direction for a click/poke:
   *  - If pointer moved slightly during the tap, follow that motion vector.
   *  - Otherwise push radially from the touched edge toward the muscle's local center
   *    (like pressing into a soft cushion) with tiny natural angle variation.
   */
  _computePokeDir(hit, dxPx = 0, dyPx = 0) {
    const moveMag = Math.hypot(dxPx, dyPx);
    if (moveMag > 1.5) {
      return [dxPx / moveMag, dyPx / moveMag];
    }
    const centers = this.rigConfig.zoneCenters || ZONE_CENTERS;
    let [cx, cy] = centers[hit.zone] || ZONE_CENTERS[hit.zone] || [0.5, 0.45];
    if (hit.zone === "chest") {
      // Independent left/right pectoral centers
      const cR = centers.chestRight || [0.39, 0.305];
      const cL = centers.chestLeft || [0.61, 0.305];
      [cx, cy] = hit.normX < 0.5 ? cR : cL;
    } else if (hit.zone === "thighs") {
      const tR = centers.thighRight || [0.41, 0.695];
      const tL = centers.thighLeft || [0.59, 0.695];
      [cx, cy] = hit.normX < 0.5 ? tR : tL;
    }
    let vx = cx - hit.normX;
    let vy = cy - hit.normY;
    const mag = Math.hypot(vx, vy);
    if (mag < 0.018) {
      const a = this._rand() * Math.PI * 2;
      return [Math.cos(a) * 0.65, Math.sin(a) * 0.65 + 0.25];
    }
    vx /= mag;
    vy /= mag;
    // Slight organic angle variation (±14°) so repeated clicks feel alive
    const jitter = (this._rand() - 0.5) * 0.48;
    const c = Math.cos(jitter);
    const s = Math.sin(jitter);
    return [vx * c - vy * s, vx * s + vy * c];
  }

  /**
   * Apply a directional elastic impulse ONLY to the touched synthetic-muscle layer/zone,
   * plus anatomically directional secondary coupling to adjacent black musculature across part seams.
   * Strictly skipped for metallic armor hits (`material !== "muscle"`).
   */
  _applyMuscleImpulse(hit, dirX, dirY, strength = 1.0) {
    if (!hit || hit.material !== "muscle") return;
    const { zone, layerId, fracX, fracY, normX } = hit;

    // Localized pinpoint vertex bounce on the hit layer
    const ps = this.pokeSprings[layerId];
    if (ps) {
      ps.fracX = fracX;
      ps.fracY = fracY;
      ps.sx.impulse(clamp(dirX * 175 * strength, -230, 230));
      ps.sy.impulse(clamp(dirY * 175 * strength, -230, 230));
    }

    // Zone-specific soft-muscle oscillator + directional cross-part adjacent-muscle coupling
    const ix = clamp(dirX * 130 * strength, -195, 195);
    const iy = clamp(dirY * 130 * strength, -195, 195);
    const pullingDown = dirY > 0;

    if (zone === "neck") {
      this.springs.neckSoftX.impulse(ix * 0.72);
      this.springs.neckSoftY.impulse(iy * 0.72);
      // Adjacent coupling: neck <-> upper chest (stronger when pulling down toward chest)
      this._impulseChest(ix * 0.22, iy * (pullingDown ? 0.34 : 0.22));
    } else if (zone === "chest") {
      // Independent L/R chest springs (100% hit side, 22% cross-side coupling)
      this._impulseChest(ix, iy, normX);
      // Adjacent coupling: chest <-> neck (downward pull tugs lower neck smoothly; upward push compresses lightly)
      this.springs.neckSoftX.impulse(ix * 0.18);
      this.springs.neckSoftY.impulse(iy * (pullingDown ? 0.36 : 0.20));
      // Adjacent coupling: chest <-> abs
      this.springs.absSoftX.impulse(ix * 0.18);
      this.springs.absSoftY.impulse(iy * (pullingDown ? 0.28 : 0.20));
      // Adjacent coupling: lateral chest tug gently pulls same-side inner bicep
      if (normX >= 0.5) {
        this.springs.armLSoftX.impulse(ix * 0.22);
        this.springs.armLSoftY.impulse(iy * 0.20);
      } else {
        this.springs.armRSoftX.impulse(ix * 0.22);
        this.springs.armRSoftY.impulse(iy * 0.20);
      }
    } else if (zone === "abs") {
      this.springs.absSoftX.impulse(ix);
      this.springs.absSoftY.impulse(iy);
      // Adjacent coupling: pushing abs up compresses chest more; pulling abs down pushes groin more
      this._impulseChest(ix * 0.20, iy * (pullingDown ? 0.24 : 0.34));
      this.springs.pelvisSoftX.impulse(ix * 0.22);
      this.springs.pelvisSoftY.impulse(iy * (pullingDown ? 0.34 : 0.24));
    } else if (zone === "arm_left") {
      this.springs.armLSoftX.impulse(ix * 0.85);
      this.springs.armLSoftY.impulse(iy * 0.85);
      // Adjacent coupling: left bicep (right screen) <-> same-side chest (strong) + opposite chest (light)
      this._impulseChest(ix * 0.36, iy * 0.32, 0.75);
    } else if (zone === "arm_right") {
      this.springs.armRSoftX.impulse(ix * 0.85);
      this.springs.armRSoftY.impulse(iy * 0.85);
      // Adjacent coupling: right bicep (left screen) <-> same-side chest (strong) + opposite chest (light)
      this._impulseChest(ix * 0.36, iy * 0.32, 0.25);
    } else if (zone === "pelvis") {
      this.springs.pelvisSoftX.impulse(ix * 1.12);
      this.springs.pelvisSoftY.impulse(iy * 1.12);
      // Adjacent coupling: groin <-> inner thighs & lower abs
      this._impulseThigh(ix * 0.36, iy * (pullingDown ? 0.42 : 0.30));
      this.springs.absSoftX.impulse(ix * 0.20);
      this.springs.absSoftY.impulse(iy * (pullingDown ? 0.22 : 0.32));
      // Sync pinpoint bounce to torso_base too when hit landed on pelvis/legs groin edge
      if ((layerId === "legs_base" || layerId === "pelvis_base") && this.pokeSprings.torso_base) {
        const tps = this.pokeSprings.torso_base;
        const tbb = this.engine.layerMap.get("torso_base")?.def?.bbox || [370, 259, 1382, 1580];
        const pad = 16;
        const bx0 = Math.max(0, tbb[0] - pad);
        const by0 = Math.max(0, tbb[1] - pad);
        const bw = Math.max(1, Math.min(this.engine.canvasWidth, tbb[2] + pad) - bx0);
        const bh = Math.max(1, Math.min(this.engine.canvasHeight, tbb[3] + pad) - by0);
        tps.fracX = clamp((hit.x - bx0) / bw, 0.25, 0.75);
        tps.fracY = clamp((hit.y - by0) / bh, 0.72, 0.98);
        tps.sx.impulse(clamp(dirX * 170 * strength, -220, 220));
        tps.sy.impulse(clamp(dirY * 170 * strength, -220, 220));
      }
    } else if (zone === "thighs") {
      // Independent L/R thigh springs (100% hit side, 22% cross-side coupling)
      this._impulseThigh(ix, iy, normX);
      // Adjacent coupling: inner thighs <-> groin (torso_base + synced backing pelvis on legs_base)
      this.springs.pelvisSoftX.impulse(ix * 0.40);
      this.springs.pelvisSoftY.impulse(iy * (pullingDown ? 0.48 : 0.34));
    }
  }

  /**
   * Trigger a tactile poke/click reaction on a detected body zone.
   */
  handlePoke(hit, dxPx = 0, dyPx = 0) {
    if (!hit) return;
    const wasDrowsy = this._wakeFromDrowsy(true);

    const { zone, material, normX, normY } = hit;
    const sfxMat = hit.sfxMaterial || material;
    const [dirX, dirY] = this._computePokeDir(hit, dxPx, dyPx);
    const sideSign = normX < 0.5 ? 1 : -1;
    const glanceX = clamp((normX - 0.5) * 2.2, -0.55, 0.55);
    const glanceY = clamp((normY - 0.14) * 1.4, -0.45, 0.65);

    this._applyMeterDelta(zone, material === "armor" && zone !== "head" && zone !== "dorsal_fin" ? 0.25 : 1.0);

    // Strictly apply soft-muscle vertex bounce ONLY when touching dark synthetic musculature
    if (material === "muscle" && this.softMuscleEnabled) {
      this._applyMuscleImpulse(hit, dirX, dirY, 1.0);
    }

    if (zone === "head" || zone === "dorsal_fin" || zone === "horns") {
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(sideSign * 0.85);
      if (this._hasHorns) this.springs.horns.impulse(sideSign * 0.16);
      this.springs.headTilt.impulse(sideSign * 0.28);
      this.springs.headY.impulse(-0.32);
      if (!wasDrowsy) {
        this._setReaction("poke_head", 0.55, {
          browDelta: zone === "dorsal_fin" || zone === "horns" ? -0.30 : -0.18,
          gazeX: glanceX,
          gazeY: -0.45,
        });
        this.onSfx("touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "wing_left" || zone === "wing_right") {
      if (this._hasWings) {
        if (zone === "wing_left") {
          this.springs.wingL.impulse(-0.55);
          this.springs.wingR.impulse(-0.12);
        } else {
          this.springs.wingR.impulse(-0.55);
          this.springs.wingL.impulse(-0.12);
        }
      }
      this.springs.headTilt.impulse(zone === "wing_left" ? 0.14 : -0.14);
      if (!wasDrowsy) {
        this._setReaction("poke_wing", 0.62, { browDelta: -0.22, gazeX: glanceX, gazeY: 0.18 });
        this.onSfx("touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "neck") {
      this.springs.headY.impulse(-0.35);
      if (this._hasDorsalFin) this.springs.dorsalFin.impulse(sideSign * 0.4);
      if (!wasDrowsy) {
        this._setReaction("poke_neck", 0.6, { browDelta: 0.25, browAsym: 0.22, gazeX: glanceX, gazeY: 0.25 });
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "chest") {
      if (material === "muscle") {
        this.springs.chestPuff.impulse(-0.28 * Math.max(0.45, this.softMuscleScale));
      }
      if (!wasDrowsy) {
        this._setReaction("poke_chest", 0.65, { browDelta: -0.25, gazeX: glanceX, gazeY: 0.42 });
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "abs") {
      if (material === "muscle") {
        this.springs.recoil.impulse(0.65 * Math.max(0.45, this.softMuscleScale));
      }
      if (!wasDrowsy) {
        this._setReaction("poke_abs", 0.65, { browDelta: 0.22, squintDelta: 0.14, gazeX: glanceX, gazeY: 0.55 });
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "arm_left" || zone === "arm_right" || zone === "hand_left" || zone === "hand_right") {
      const isLeft = zone === "arm_left" || zone === "hand_left";
      const swing = (zone.startsWith("hand_") ? 0.34 : 0.42) * this.motionScale.armSwing;
      if (isLeft) {
        this.springs.armL.impulse(-swing);
      } else {
        this.springs.armR.impulse(swing);
      }
      if (!wasDrowsy) {
        this._setReaction("poke_arm", 0.55, { browDelta: -0.15, gazeX: glanceX, gazeY: 0.32 });
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "pelvis") {
      if (material === "muscle") {
        const pScale = Math.max(0.45, this.softMuscleScale);
        this.springs.recoil.impulse(1.45 * pScale);
        this._impulseTail(1.15 * pScale);
        this.springs.dorsalFin.impulse(-0.70 * pScale);
      }
      if (!wasDrowsy) {
        this._setReaction("poke_pelvis", 0.95, {
          browDelta: 0.62,
          browAsym: 0.25,
          squintDelta: 0.26,
          gazeX: glanceX,
          gazeY: 0.62,
          jawBump: 0.24,
        });
        this.onSfx(sfxMat === "muscle" ? "touch_startle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "thighs") {
      if (material === "muscle") {
        this._impulseTail(0.65 * Math.max(0.45, this.softMuscleScale));
      }
      if (!wasDrowsy) {
        this._setReaction("poke_thigh", 0.72, {
          browDelta: 0.36,
          squintDelta: 0.16,
          gazeX: glanceX,
          gazeY: 0.65,
        });
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "feet") {
      // Pure metallic greaves/feet: crisp armor knock + quick downward glance, ZERO thigh/groin wobble
      if (!wasDrowsy) {
        this._setReaction("poke_feet", 0.5, { browDelta: -0.1, gazeX: glanceX, gazeY: 0.68 });
        this.onSfx("touch_armor", { happiness: this._happiness });
      }
    } else if (zone === "tail") {
      this._impulseTail(clamp(dirX * 1.45 || 1.35, -1.65, 1.65));
      this.springs.recoil.impulse(0.85);
      this.springs.headTilt.impulse(0.24);
      if (!wasDrowsy) {
        this._setReaction("poke_tail", 0.75, {
          browDelta: 0.28,
          gazeX: 0.55,
          gazeY: 0.45,
          jawBump: 0.14,
        });
        this.onSfx("touch_tail", { happiness: this._happiness });
      }
    }
  }

  /**
   * Handle head/dorsal-fin petting/rubbing gesture (increases hidden happiness, cools overload).
   * Strictly bounded head tilt so neck_collar & head_base stay seamlessly locked.
   */
  handlePet(hit, dxPx = 0, dyPx = 0) {
    if (!hit) return;
    if (hit.zone !== "head" && hit.zone !== "dorsal_fin" && hit.zone !== "horns") return;

    this._wakeFromDrowsy(false);
    const key = hit.zone === "dorsal_fin" || hit.zone === "horns" ? "fin_pat" : "head_pat";
    this._applyMeterDelta(key, 0.35);
    this.cumulativeWorkSec = Math.max(0, this.cumulativeWorkSec - 4.0);

    // Dampened, bounded tilt impulse so rapid rubbing never cranks the head off the neck
    const rawLean = clamp(dxPx * 0.0045, -0.12, 0.12);
    const currentTilt = this.springs.headTilt.x;
    const room = currentTilt * rawLean > 0 ? Math.max(0, 1.0 - Math.abs(currentTilt) / 0.13) : 1.0;
    this.springs.headTilt.impulse(rawLean * room);
    this.springs.dorsalFin.impulse(-rawLean * 0.95);
    this._impulseTail(rawLean * 1.2);
    this.springs.headY.impulse(clamp(dyPx * 0.008, -0.14, 0.14));

    this._setReaction("pet_happy", 0.85, {
      browDelta: -0.42,
      squintDelta: 0.30, // pleased soft eye narrowing
      gazeX: 0,
      gazeY: -0.22,
    });

    if (this._patSfxCooldown <= 0) {
      this._patSfxCooldown = 0.48;
      this.engine.vfx?.spawnHappySparkle(hit.x, hit.y - 24, 3);
      this.onSfx("touch_pat", { happiness: this._happiness });
    }
  }

  /**
   * Handle drag/stroking across ANY body zone:
   *  - Head / dorsal fin -> delegates to pleasant `handlePet`.
   *  - Synthetic musculature -> pushes localized & zone soft-body physics directly along `(dxPx, dyPx)`.
   *  - Tail -> whips smoothly in stroke direction.
   *  - Metallic armor -> rigid tap/swing feedback ONLY (zero black-muscle bounce).
   */
  handleRub(hit, dxPx = 0, dyPx = 0) {
    if (!hit) return;
    if (hit.zone === "head" || hit.zone === "dorsal_fin" || hit.zone === "horns") {
      this.handlePet(hit, dxPx, dyPx);
      return;
    }

    this._wakeFromDrowsy(false);
    const moveMag = Math.hypot(dxPx, dyPx);
    if (moveMag < 0.5) return;

    const dirX = dxPx / moveMag;
    const dirY = dyPx / moveMag;
    const speedScale = clamp(moveMag / 16.0, 0.25, 1.35);
    const { zone, material, normX, normY } = hit;
    const sfxMat = hit.sfxMaterial || material;
    const glanceX = clamp((normX - 0.5) * 2.1, -0.55, 0.55);
    const glanceY = clamp((normY - 0.14) * 1.4, -0.45, 0.65);

    // Distance-normalized meter accumulation (independent of mouse polling rate; ~115px stroke ≈ 1 poke)
    const strokeUnits = clamp(moveMag, 0, 28) / 115.0;
    const meterScale = material === "muscle" || zone === "tail" ? strokeUnits : strokeUnits * 0.22;
    this._applyMeterDelta(zone, meterScale);

    if (material === "muscle" && this.softMuscleEnabled) {
      this._applyMuscleImpulse(hit, dirX, dirY, 0.68 * speedScale);
    }

    if (zone === "wing_left" || zone === "wing_right") {
      const wImp = clamp(-dirY * 0.24 * speedScale - Math.abs(dirX) * 0.10, -0.36, 0.36);
      if (zone === "wing_left") this.springs.wingL.impulse(wImp);
      else this.springs.wingR.impulse(wImp);
      this._setReaction("rub_wing", 0.65, { browDelta: -0.22, gazeX: glanceX, gazeY: 0.20 });
      if (this._rubSfxCooldown <= 0) {
        this._rubSfxCooldown = 0.44;
        this.onSfx("touch_armor", { happiness: this._happiness, gesture: "rub" });
      }
      return;
    }

    if (zone === "tail") {
      this._impulseTail(clamp(dirX * 0.42 * speedScale, -0.65, 0.65));
      this._setReaction("rub_tail", 0.65, { browDelta: 0.22, gazeX: 0.52, gazeY: 0.42 });
      if (this._rubSfxCooldown <= 0) {
        this._rubSfxCooldown = 0.42;
        this.onSfx("touch_tail", { happiness: this._happiness });
      }
      return;
    }

    if (zone === "arm_left" || zone === "hand_left") {
      this.springs.armL.impulse(clamp(-dirX * 0.14 * speedScale * this.motionScale.armSwing, -0.25, 0.25));
    } else if (zone === "arm_right" || zone === "hand_right") {
      this.springs.armR.impulse(clamp(-dirX * 0.14 * speedScale * this.motionScale.armSwing, -0.25, 0.25));
    }

    if (zone === "pelvis" && material === "muscle") {
      this._setReaction("rub_pelvis", 0.85, {
        browDelta: 0.55,
        browAsym: 0.22,
        squintDelta: 0.24,
        gazeX: glanceX,
        gazeY: 0.60,
        jawBump: 0.16,
      });
    } else if (zone === "thighs" && material === "muscle") {
      this._setReaction("rub_thigh", 0.7, {
        browDelta: 0.30,
        squintDelta: 0.14,
        gazeX: glanceX,
        gazeY: 0.62,
      });
    } else if (zone === "abs" && material === "muscle") {
      this._setReaction("rub_abs", 0.65, {
        browDelta: 0.18,
        squintDelta: 0.12,
        gazeX: glanceX,
        gazeY: 0.52,
      });
    } else {
      this._setReaction("rub_body", 0.6, {
        browDelta: zone === "chest" ? -0.18 : 0.12,
        gazeX: glanceX,
        gazeY: glanceY,
      });
    }

    if (this._rubSfxCooldown <= 0) {
      this._rubSfxCooldown = 0.44;
      if (zone === "pelvis" && sfxMat === "muscle") {
        this.onSfx("touch_startle", { happiness: this._happiness, gesture: "rub" });
      } else {
        this.onSfx(sfxMat === "muscle" ? "touch_muscle" : "touch_armor", {
          happiness: this._happiness,
          gesture: "rub",
        });
      }
    }
  }

  /** Helper for testing time-based drowsiness (5m), sleeping (10m) & overheat tiers immediately (mutually exclusive). */
  simulateIdleTime(seconds) {
    const sec = Math.max(0, Number(seconds) || 0);
    if (sec >= 600 && this.manifest.states.sleeping) {
      this.stateName = "sleeping";
      this.idleElapsed = sec;
      this.cumulativeWorkSec = 0;
      this._overload = 0;
      this.onAutoStateChange?.("sleeping");
    } else if (sec >= 300 && this.manifest.states.drowsy) {
      this.stateName = "drowsy";
      this.idleElapsed = sec;
      this.cumulativeWorkSec = 0;
      this._overload = 0;
      this.onAutoStateChange?.("drowsy");
    } else {
      if (this.stateName === "sleeping" || this.stateName === "drowsy") {
        this.stateName = "idle";
        this.onAutoStateChange?.("idle");
      }
      this.idleElapsed = sec;
      this.sleepyFactor = 0;
    }
  }

  simulateWorkTime(seconds) {
    const sec = Math.max(0, Number(seconds) || 0);
    this.cumulativeWorkSec = sec;
    if (sec > 0) {
      // Wake from drowsy so overheat & sleep never overlap
      this.idleElapsed = 0;
      this.sleepyFactor = 0;
    } else {
      this._overload = 0;
    }
    this._computeOverheatAndBlush();
  }

  _computeOverheatAndBlush() {
    if (this.stateName === "error") {
      this.overheatTier = 3;
      this.overheatVfxScale = 1.0;
      return 0.0;
    }
    if (this.sleepyFactor > 0.35 || this.stateName === "drowsy" || this.stateName === "sleeping") {
      this.overheatTier = 0;
      this.overheatVfxScale = 1.0;
      return 0.0;
    }
    const isActiveWork = this.stateName === "thinking" || this.stateName === "working";
    const workTier = !isActiveWork
      ? 0
      : this.cumulativeWorkSec >= 1800
      ? 2
      : this.cumulativeWorkSec >= 600
      ? 1
      : 0;
    const meterTier = this._overload >= 78 ? 2 : this._overload >= 40 ? 1 : 0;
    this.overheatTier = Math.max(workTier, meterTier);
    this.overheatVfxScale = meterTier > workTier ? 0.5 : 1.0;
    return smoothstep(20, 82, this._overload) * 0.85;
  }

  /** Sync real wall-clock active work seconds reported by bridge/server.py (survives reloads/hidden tabs). */
  syncServerWorkTime(seconds) {
    const sec = Math.max(0, Number(seconds) || 0);
    if (sec > this.cumulativeWorkSec) {
      this.cumulativeWorkSec = sec;
    }
  }

  /** Advance wall-clock companion timers (work overheat, idle drowsiness, overload cooldown) even while tab is hidden. */
  advanceWallClock(wallDt) {
    const dt = Math.max(0, Math.min(wallDt, 3600));
    if (dt <= 0) return;
    if (this.stateName === "idle" || this.stateName === "drowsy" || this.stateName === "sleeping") {
      this.idleElapsed += dt;
      if (this.idleElapsed >= 300 || this.stateName === "drowsy" || this.stateName === "sleeping") {
        this.cumulativeWorkSec = 0;
      } else {
        this.cumulativeWorkSec = Math.max(0, this.cumulativeWorkSec - dt * 2.0);
      }
    } else if (this.stateName === "thinking" || this.stateName === "working") {
      this.idleElapsed = 0;
      this.cumulativeWorkSec += dt;
    } else {
      this.idleElapsed = 0;
    }

    if (this._overloadHoldTimer > 0) {
      this._overloadHoldTimer = Math.max(0, this._overloadHoldTimer - dt);
    }
    if (this._overload > 0 && this._overloadHoldTimer <= 0) {
      const coolRate =
        this.stateName === "done"
          ? 7.5
          : this.stateName === "idle"
          ? 5.0
          : 3.8;
      this._overload = Math.max(0, this._overload - dt * coolRate);
    }
  }

  triggerBlink() {
    this.blinkPhase = 0;
    this.blinkDuration = 0.17;
  }

  _updateBlink(dt, reactSquint) {
    if (this.overrides.blink !== null) {
      this.blinkValue = this.overrides.blink;
      return;
    }

    const lidFloor = this.eyelidSquintFloor;
    if (this.stateName === "sleeping") {
      // On the verge of falling asleep: heavy drowsy eyelids (~55-70% iris covered) keeping eyes clearly visible
      this.blinkPhase = -1;
      const nodCycle = Math.sin(this.time * 0.72) * 0.5 + 0.5;
      const sleepOff = lidFloor * 0.65;
      const sleepLid = clamp(
        0.54 + sleepOff + Math.pow(nodCycle, 1.4) * 0.11 + reactSquint,
        0.48 + sleepOff,
        0.72 + sleepOff
      );
      this.blinkValue = lerp(this.blinkValue, sleepLid, 1 - Math.exp(-4.5 * dt));
      return;
    }

    // Expressive base eyelid level per state (calibrated to eyelidSlidePx = -32px linear eye opening;
    // characters with deeper eyelid dead-zones supply `eyelidSquintFloor` / `idleEyelidBase`)
    let baseLid = 0;
    const drowsyFloor = Math.max(lidFloor * 0.85, this.idleEyelidBase * 0.55);
    if (this.stateName === "thinking") baseLid = 0.28 + lidFloor * 0.55;      // focused squint
    else if (this.stateName === "working") baseLid = 0.12 + lidFloor * 0.95;  // crisp attentive gaze
    else if (this.stateName === "waiting") baseLid = 0.06;                    // bright open attentive eyes
    else if (this.stateName === "error") baseLid = 0.14 + lidFloor * 1.0;     // sharp fault glare
    else if (this.stateName === "done") baseLid = 0.34 + lidFloor * 0.35;     // satisfied smile squint
    else if (this.stateName === "drowsy") {
      // Gently bobbing sleepy half-lids so drowsiness reads clearly without lifting back to idle height
      const drowsyCycle = Math.sin(this.time * 0.85) * 0.5 + 0.5;
      const drowsyAmp = lidFloor > 0 ? 0.12 : 0.18;
      baseLid = clamp(
        0.36 + drowsyFloor + Math.pow(drowsyCycle, 1.25) * drowsyAmp,
        0.34 + drowsyFloor,
        0.55 + drowsyFloor
      );
    } else if (this.stateName === "idle") {
      // Composed resting lid (optional per-character) + gentle warm softness at high happiness
      baseLid = this.idleEyelidBase + smoothstep(60, 95, this._happiness) * (this.idleEyelidBase > 0 ? 0.06 : 0.14);
    }

    const maxBase = this.stateName === "drowsy" ? 0.56 + drowsyFloor : 0.85;
    const effSquint =
      reactSquint > 0.005 && lidFloor > 0 && baseLid < lidFloor
        ? reactSquint + (lidFloor - baseLid) * smoothstep(0.0, 0.10, reactSquint)
        : reactSquint;
    const targetLid = clamp(baseLid + effSquint, 0, maxBase);

    if (this.blinkPhase >= 0) {
      this.blinkPhase += dt / this.blinkDuration;
      if (this.blinkPhase >= 1.0) {
        this.blinkPhase = -1;
        this.blinkValue = targetLid;
        if (this.pendingDoubleBlink) {
          this.pendingDoubleBlink = false;
          this.blinkTimer = 0.12;
        } else {
          // Slower heavy blink interval when thinking or drowsy
          const slowBias = this.stateName === "thinking" || this.sleepyFactor > 0.3 ? 1.45 : 1.0;
          this.blinkTimer = (2.4 + this._rand() * 3.4) * slowBias;
        }
      } else {
        const p = this.blinkPhase;
        if (p < 0.38) {
          const t = p / 0.38;
          this.blinkValue = lerp(targetLid, 1.0, t * t * (3 - 2 * t));
        } else if (p < 0.52) {
          this.blinkValue = 1.0;
        } else {
          const t = (p - 0.52) / 0.48;
          this.blinkValue = lerp(1.0, targetLid, t * t * (3 - 2 * t));
        }
      }
    } else {
      this.blinkTimer -= dt;
      if (this.blinkTimer <= 0) {
        this.blinkPhase = 0;
        const sleepySlow = this.sleepyFactor > 0.3 ? 0.20 : this.stateName === "thinking" ? 0.08 : 0.0;
        this.blinkDuration = 0.15 + this._rand() * 0.05 + sleepySlow;
        this.pendingDoubleBlink = this.sleepyFactor < 0.3 && this._rand() < 0.18;
      }

      this.blinkValue = lerp(this.blinkValue, targetLid, 1 - Math.exp(-7.2 * dt));
    }
  }

  _computeSpeechJaw(t) {
    if (this.externalAudioAmp !== null) {
      return clamp(this.externalAudioAmp, 0, 1);
    }
    // Natural multi-syllable speech envelope with lively vowel peaks & brief phrase pauses
    const phraseWave = Math.sin(t * 1.15) * 0.5 + 0.5;
    const phraseGate = smoothstep(0.12, 0.30, phraseWave);
    const sylA = Math.pow(Math.max(0, Math.sin(t * 6.6)), 1.25);
    const sylB = Math.pow(Math.max(0, Math.sin(t * 10.1 + 1.3)), 1.5);
    const stress = 0.68 + 0.32 * Math.sin(t * 2.7 + 0.6);
    const env = (0.58 * sylA + 0.42 * sylB) * stress * phraseGate;
    return clamp(env * 1.0, 0.08, 1.0);
  }

  update(dt, wallDt = dt) {
    const rawSafeDt = Math.max(0, Math.min(Number(dt) || 0, 0.08));
    const dmgCtrl = this.destruction && this.destruction.enabled ? this.destruction : null;
    if (dmgCtrl) {
      dmgCtrl.update(rawSafeDt, this);
    }
    const safeDt = dmgCtrl && dmgCtrl.getHitstopActive() ? rawSafeDt * 0.12 : rawSafeDt;
    const realDt = Math.max(rawSafeDt, Math.min(Number(wallDt) || rawSafeDt, 3600));
    this.time += safeDt;
    this.stateTime += realDt;
    this._patSfxCooldown = Math.max(0, this._patSfxCooldown - safeDt);
    this._rubSfxCooldown = Math.max(0, this._rubSfxCooldown - safeDt);
    this._respondingSfxCooldown = Math.max(0, this._respondingSfxCooldown - realDt);
    this._audioBeatCooldown = Math.max(0, this._audioBeatCooldown - safeDt);
    this._blastShakeTimer = Math.max(0, this._blastShakeTimer - safeDt);
    this.audioEnergy.timer = Math.max(0, this.audioEnergy.timer - safeDt);

    // 1. Update wall-clock companion timers & hidden meters (immune to background/30fps throttling)
    this.advanceWallClock(realDt);

    // Gentle happiness drift toward comfortable baseline (25) over very long spans
    if (this._happiness > 25) {
      this._happiness = Math.max(25, this._happiness - realDt * 0.06);
    } else if (this._happiness < 25) {
      this._happiness = Math.min(25, this._happiness + realDt * 0.12);
    }

    // Auto-transition: idle -> drowsy (5m / 300s) -> sleeping (10m / 600s)
    // Check >= 600s first so returning after 10+ minutes hidden transitions straight to `sleeping`.
    if (
      (this.stateName === "idle" || this.stateName === "drowsy") &&
      this.idleElapsed >= 600 &&
      this.manifest.states.sleeping
    ) {
      this.setState("sleeping");
      this.onAutoStateChange?.("sleeping");
    } else if (this.stateName === "idle" && this.idleElapsed >= 300 && this.manifest.states.drowsy) {
      this.setState("drowsy");
      this.onAutoStateChange?.("drowsy");
    }
    const targetSleepy =
      this.stateName === "sleeping" ? 1.0 : this.stateName === "drowsy" ? 0.58 : 0.0;
    this.sleepyFactor = lerp(this.sleepyFactor, targetSleepy, 1 - Math.exp(-1.5 * safeDt));

    // Overheat tier & body-interaction blush calculation:
    //   error state ONLY -> Tier 3 (strongest smoke + sparks, no blush)
    //   workTier (active thinking/working ONLY): >= 10 min (600s) -> Tier 1, >= 30 min (1800s) -> Tier 2
    //   meterTier: >= 40 -> Tier 1, >= 78 -> Tier 2 (50% VFX intensity + subtle rosy cheek blush!)
    const preFaults = dmgCtrl ? dmgCtrl.faults : null;
    const preCoreOffline = Boolean(preFaults && preFaults.coreOffline);
    const targetBlush = preCoreOffline ? 0.0 : this._computeOverheatAndBlush();
    const kBlush = 1 - Math.exp(-3.8 * safeDt);
    this.blushFactor = lerp(this.blushFactor, targetBlush, kBlush);

    // Decay transient reaction overlay with staggered biological timing (gaze -> brow/lid -> jaw)
    let reactGazeStrength = 0;
    let reactBrowStrength = 0;
    let reactJawStrength = 0;
    if (this.reaction.timer > 0) {
      this.reaction.timer = Math.max(0, this.reaction.timer - safeDt);
      this.reaction.elapsed += safeDt;
      const elapsed = this.reaction.elapsed;
      const u = this.reaction.timer / Math.max(0.05, this.reaction.duration);
      const fadeOut = smoothstep(0, 0.35, u);
      reactGazeStrength = reactionChannelEnv(elapsed, 0.0, 0.025, fadeOut);   // Immediate gaze lead (0ms)
      reactBrowStrength = reactionChannelEnv(elapsed, 0.045, 0.045, fadeOut); // ~3 frames later: brows & eyelids
      reactJawStrength = reactionChannelEnv(elapsed, 0.085, 0.050, fadeOut);  // ~5 frames later: jaw & mouth
    }

    // 2. Smoothly cross-fade state parameters with staggered response speeds
    const target = this.manifest.states[this.stateName];
    const kGaze = 1 - Math.exp(-12.0 * safeDt);
    const kOptic = 1 - Math.exp(-8.5 * safeDt);
    const kBrow = 1 - Math.exp(-7.2 * safeDt);
    const kJaw = 1 - Math.exp(-5.0 * safeDt);
    const s = this.curState;
    for (let i = 0; i < 3; i++) {
      s.eyeColor[i] = lerp(s.eyeColor[i], target.eyeColor[i], kOptic);
    }
    s.eyeIntensity = lerp(s.eyeIntensity, target.eyeIntensity, kOptic);
    s.eyePulseSpeed = lerp(s.eyePulseSpeed, target.eyePulseSpeed, kOptic);
    s.eyePulseAmp = lerp(s.eyePulseAmp, target.eyePulseAmp, kOptic);
    s.breathSpeed = lerp(s.breathSpeed, target.breathSpeed, kJaw);
    s.breathAmp = lerp(s.breathAmp, target.breathAmp, kJaw);
    s.browAngle = lerp(s.browAngle, target.browAngle, kBrow);
    s.browOffsetY = lerp(s.browOffsetY, target.browOffsetY, kBrow);
    s.jawTarget = lerp(s.jawTarget, target.jawTarget, kJaw);
    s.tailWagSpeed = lerp(s.tailWagSpeed, target.tailWagSpeed, kJaw);
    s.tailWagAmp = lerp(s.tailWagAmp, target.tailWagAmp, kJaw);
    s.headTiltBias = lerp(s.headTiltBias, target.headTiltBias, kJaw);

    const physStr = this.overrides.physicsStrength;
    const happyBoost = smoothstep(50, 95, this._happiness); // 0..1 warm liveliness bonus

    // Smooth rhythm-only WASAPI audio bands (0 when disabled, silent, sleeping, error, or coreOffline)
    const audioActive =
      this.audioReactiveEnabled &&
      !preCoreOffline &&
      this.stateName !== "sleeping" &&
      this.stateName !== "error" &&
      this.audioEnergy.timer > 0;

    // Sustained music wakes companion from `drowsy`, while `sleeping` stays sound asleep!
    const musicHearingSignal =
      audioActive &&
      this.audioEnergy.rhythm >= 0.30 &&
      this.audioEnergy.bass + this.audioEnergy.mid + this.audioEnergy.beat >= 0.24;
    if (this.stateName === "drowsy" && musicHearingSignal) {
      this._musicWakeTimer += safeDt;
      if (this._musicWakeTimer >= 0.35) {
        this._musicWakeTimer = 0;
        this._wakeFromDrowsy(false, true, "drowsy", false);
      }
    } else {
      this._musicWakeTimer = Math.max(0, this._musicWakeTimer - safeDt * 2.0);
    }
    // Keep companion awake while actively listening to music in `idle` (never fall asleep mid-song)
    if (this.stateName === "idle" && musicHearingSignal) {
      this.idleElapsed = 0;
    }
    const audioStateScale =
      this.stateName === "drowsy" || this.stateName === "thinking" ? 0.35 : 1.0;
    const audioGate = audioActive
      ? smoothstep(0, 0.12, this.audioEnergy.timer) * clamp(this.audioSensitivity, 0, 1.5) * 1.5 * audioStateScale
      : 0.0;
    const kAudioUp = 1 - Math.exp(-16.0 * safeDt);
    const kAudioDn = 1 - Math.exp(-6.5 * safeDt);
    this._smoothAudioBass = smoothAudioBand(this._smoothAudioBass, this.audioEnergy.bass * audioGate, kAudioUp, kAudioDn);
    this._smoothAudioMid = smoothAudioBand(this._smoothAudioMid, this.audioEnergy.mid * audioGate, kAudioUp, kAudioDn);
    this._smoothAudioHigh = smoothAudioBand(this._smoothAudioHigh, this.audioEnergy.high * audioGate, kAudioUp, kAudioDn);
    this._smoothAudioBeat = smoothAudioBand(this._smoothAudioBeat, this.audioEnergy.beat * audioGate, kAudioUp, kAudioDn);

    // Smooth periodicity confidence & tempo-locked music groove vs calm speech listening
    const targetRhythm = audioActive ? this.audioEnergy.rhythm : 0.0;
    this._smoothAudioRhythm = lerp(
      this._smoothAudioRhythm,
      targetRhythm,
      1 - Math.exp(-(targetRhythm > this._smoothAudioRhythm ? 2.6 : 2.2) * safeDt)
    );
    const rhythmConf = smoothstep(0.18, 0.68, this._smoothAudioRhythm);

    const targetTempoHz = clamp(this.audioEnergy.tempoHz || 0.9, 0.42, 1.20);
    this._smoothAudioTempoHz = lerp(
      this._smoothAudioTempoHz,
      targetTempoHz,
      1 - Math.exp(-2.0 * safeDt)
    );

    // Sensitivity-independent sustained musical presence (prevents tail/groove dropout between beats at <= 90% sensitivity)
    const rawPresence = audioActive
      ? clamp((this.audioEnergy.bass * 0.65 + this.audioEnergy.mid * 0.35) * rhythmConf, 0, 1.0)
      : 0.0;
    this._smoothMusicPresence = lerp(
      this._smoothMusicPresence,
      rawPresence,
      1 - Math.exp(-(rawPresence > this._smoothMusicPresence ? 3.2 : 1.15) * safeDt)
    );
    const musicPresence = this._smoothMusicPresence;

    // Apply user sensitivity ONCE cleanly (100% default = calibrated lively groove; headroom up to 150%)
    const rawMusicGroove = clamp(musicPresence * audioGate, 0, 1.65);
    this._smoothAudioGroove = lerp(
      this._smoothAudioGroove,
      rawMusicGroove,
      1 - Math.exp(-(rawMusicGroove > this._smoothAudioGroove ? 3.0 : 1.4) * safeDt)
    );
    const musicGroove = this._smoothAudioGroove;
    if (musicPresence > 0.01 && audioGate > 0.001) {
      // Calm half-beat cycle (0.55..1.20 Hz: left on odd beat, right on even beat — never pauses mid-song)
      this._audioGroovePhase = (this._audioGroovePhase + safeDt * this._smoothAudioTempoHz * Math.PI * 2) % (Math.PI * 4);
    }

    // Continuous sustained tail music envelope (slow musical release so bass gaps never stutter mid-swing)
    const tailBobTarget = clamp(
      musicPresence * audioGate * (0.86 + this.audioEnergy.bass * 0.18),
      0,
      1.65
    );
    this._audioTailBob = lerp(
      this._audioTailBob,
      tailBobTarget,
      1 - Math.exp(-(tailBobTarget > this._audioTailBob ? 3.6 : 1.35) * safeDt)
    );

    const audioMid = this._smoothAudioMid;
    const audioHigh = this._smoothAudioHigh;
    const audioBeat = this._smoothAudioBeat;
    const speechAttend = clamp(audioMid * (1.0 - rhythmConf), 0, 1.0);
    // Upper body sways once per 4-beat bar (0.5 * tempoHz = 0.28..0.60 Hz); gentle bob at 1.0 * tempoHz
    const grooveSway = Math.sin(this._audioGroovePhase * 0.5) * musicGroove;
    const grooveBob = (Math.sin(this._audioGroovePhase - Math.PI * 0.5) * 0.5 + 0.5) * musicGroove;
    const grooveHeadFollow = Math.sin(this._audioGroovePhase * 0.5 - 0.38) * musicGroove;

    // 3. Continuous phases (wrapped at 4*PI to preserve sin(phase) and sin(phase*0.5) float precision indefinitely)
    const peekSettled = Boolean(this.retreatPeek.active && this.retreatPeek.blend > 0.96 && !this.engine?.isRetreatAnimating?.());
    const dmgThreat = dmgCtrl && !this.retreatPeek.active ? dmgCtrl.threat : null;
    const dmgFaults = dmgCtrl ? dmgCtrl.faults : null;
    const coreOffline = Boolean(dmgFaults && dmgFaults.coreOffline);
    const coreConvulse = coreOffline && dmgFaults ? clamp((dmgFaults.coreShutdownConvulseTimer || 0) / 0.65, 0, 1) : 0;
    const headSevered = Boolean(dmgFaults && dmgFaults.headSevered);
    const isBlind = Boolean(dmgFaults && dmgFaults.blind);
    const chassisPoweredOff = coreOffline || headSevered;
    const aliveMotion = coreOffline ? 0.0 : headSevered ? 0.08 : 1.0;

    const effBreathSpeed = lerp(s.breathSpeed, 0.22, this.sleepyFactor) * (coreOffline ? 0.0 : headSevered ? 0.35 : 1.0);
    const effBreathAmp = lerp(s.breathAmp, 1.22, this.sleepyFactor) * aliveMotion;
    this.breathPhase = (this.breathPhase + safeDt * effBreathSpeed * Math.PI * 2) % (Math.PI * 4);
    this.tailPhase = (this.tailPhase + safeDt * (chassisPoweredOff ? 0.0 : s.tailWagSpeed * (1.0 + happyBoost * 0.22)) * Math.PI * 2) % (Math.PI * 4);

    const breath = (Math.sin(this.breathPhase) * 0.5 + 0.5) * effBreathAmp;
    const breathSigned = Math.sin(this.breathPhase) * effBreathAmp;
    const bodySway =
      (Math.sin(this.time * 0.85) * 0.55 + Math.sin(this.time * 0.37) * 0.45) *
      (1.0 - this.sleepyFactor * 0.5) *
      aliveMotion;

    // Balanced anti-side-eye gaze tracking for irises (distance falloff + glance-and-return + tanh ~48% max deflection)
    // Decoupled head yaw uses wider range so 2.5D head turn & foreshortening are clearly readable without cross-eyed irises.
    this.gazeStillTimer += safeDt;
    if (this.gazeStillTimer > this.motionScale.gazeHoldSec || !this.pointerActive || this.pointerDistNorm > 1.75) {
      this.gazeAttention = lerp(this.gazeAttention, 0.0, 1 - Math.exp(-1.15 * safeDt));
    }

    const distFalloff = 1.0 / (1.0 + Math.pow(Math.max(0, this.pointerDistNorm - 0.35) * 0.85, 2));
    const clampedPtrX = Math.tanh(this.rawPointerX * 1.05) * 0.48 * distFalloff;
    const clampedPtrY = Math.tanh(this.rawPointerY * 1.05) * 0.48 * distFalloff;

    const headDistFalloff = 1.0 / (1.0 + Math.pow(Math.max(0, this.pointerDistNorm - 0.55) * 0.52, 2));
    const headPtrX = Math.tanh(this.rawPointerX * 1.35) * 0.96 * headDistFalloff;
    const headPtrY = Math.tanh(this.rawPointerY * 1.15) * 0.78 * headDistFalloff;

    // Base procedural gaze when pointer attention is relaxed
    let autoLookX = Math.sin(this.time * 0.44) * 0.20 * this.motionScale.autoLook;
    let autoLookY = Math.sin(this.time * 0.29 + 0.8) * 0.12 * this.motionScale.autoLook;

    if (this.stateName === "thinking") {
      // Strained thinking: eyes drift slowly upward-sideways as if wrestling a hard problem
      autoLookX = 0.28 + Math.sin(this.time * 0.55) * 0.18;
      autoLookY = -0.26 + Math.cos(this.time * 0.42) * 0.10;
    } else if (this.stateName === "working") {
      // Calm, deliberate code-scanning sweeps (slower & smoothly eased for readability)
      const scanPhase = (this.time * 0.55) % 1.0;
      let sweep;
      if (scanPhase < 0.72) {
        sweep = lerp(-0.34, 0.34, smoothstep(0.0, 0.72, scanPhase));
      } else {
        sweep = lerp(0.34, -0.34, smoothstep(0.72, 1.0, scanPhase));
      }
      autoLookX = sweep;
      autoLookY = 0.08 + Math.sin(this.time * 1.2) * 0.05;
    } else if (this.stateName === "waiting") {
      // Friendly golden-retriever eye contact looking slightly up toward the user
      autoLookX = Math.sin(this.time * 0.75) * 0.08;
      autoLookY = -0.14 + Math.sin(this.time * 1.1) * 0.03;
    } else if (this.stateName === "responding") {
      // Direct engaged eye contact while speaking
      autoLookX = Math.sin(this.time * 0.85) * 0.10;
      autoLookY = Math.sin(this.time * 1.6) * 0.06;
    } else if (this.stateName === "done") {
      autoLookX = Math.sin(this.time * 0.7) * 0.12;
      autoLookY = -0.08;
    } else if (this.stateName === "sleeping") {
      autoLookX = 0.0;
      autoLookY = 0.18;
    } else if (this.stateName === "drowsy") {
      autoLookX = Math.sin(this.time * 0.30) * 0.10;
      autoLookY = 0.14;
    }

    // Fast-leading gaze transition across state changes
    this._smoothAutoLookX = lerp(this._smoothAutoLookX, autoLookX, kGaze);
    this._smoothAutoLookY = lerp(this._smoothAutoLookY, autoLookY, kGaze);

    // Blend pointer glance (disabled completely when blind or power core offline!)
    let ptrBlend =
      isBlind || coreOffline
        ? 0.0
        : this.stateName === "sleeping"
        ? this.gazeAttention * 0.08
        : this.stateName === "drowsy"
        ? this.gazeAttention * 0.35
        : this.gazeAttention;
    if (dmgFaults && !isBlind && !coreOffline) {
      // 1-eye blind side: sluggish gaze awareness on the dead eye's side
      if (dmgFaults.opticLBroken && this.rawPointerX > 0.12) ptrBlend *= 0.42;
      else if (dmgFaults.opticRBroken && this.rawPointerX < -0.12) ptrBlend *= 0.42;
    }
    const blindDriftX = coreOffline ? 0.0 : isBlind ? Math.sin(this.time * 0.32) * 0.08 : this._smoothAutoLookX;
    const blindDriftY = coreOffline ? 0.24 : isBlind ? 0.08 : this._smoothAutoLookY;
    let lookX = lerp(blindDriftX, clampedPtrX, ptrBlend);
    let lookY = lerp(blindDriftY, clampedPtrY, ptrBlend);

    // Expressive head yaw/pitch goal (wider turn range while eye irises stay anti-side-eye clamped)
    let headGoalX = lerp(clamp(blindDriftX * 1.45, -0.85, 0.85), headPtrX, ptrBlend);
    let headGoalY = lerp(clamp(blindDriftY * 1.25, -0.75, 0.75), headPtrY, ptrBlend);

    // Layer touch/poke glance reaction on top (immediate gaze lead)
    if (reactGazeStrength > 0.01) {
      lookX = lerp(lookX, this.reaction.gazeX, reactGazeStrength * 0.85);
      lookY = lerp(lookY, this.reaction.gazeY, reactGazeStrength * 0.85);
      headGoalX = lerp(headGoalX, clamp(this.reaction.gazeX * 1.35, -0.95, 0.95), reactGazeStrength * 0.85);
      headGoalY = lerp(headGoalY, clamp(this.reaction.gazeY * 1.15, -0.80, 0.80), reactGazeStrength * 0.85);
    }

    // Smooth retreat-peek posture blend (0 at rest, 1 while peeking from monitor edge)
    const peekTarget = this.retreatPeek.active && !coreOffline ? 1.0 : 0.0;
    this.retreatPeek.blend = lerp(this.retreatPeek.blend, peekTarget, 1 - Math.exp(-9.0 * safeDt));
    if (this.retreatPeek.blend < 0.0005 && peekTarget === 0) this.retreatPeek.blend = 0;
    const peekBlend = this.retreatPeek.blend;
    const peekInward = this.retreatPeek.edge === "left" ? 1 : -1;

    if (peekBlend > 0.001) {
      lookX = lerp(lookX, peekInward * 0.38, peekBlend * 0.72);
      lookY = lerp(lookY, 0.0, peekBlend * 0.50);
      headGoalX = lerp(headGoalX, peekInward * 0.56, peekBlend * 0.75);
      headGoalY = lerp(headGoalY, 0.0, peekBlend * 0.65);
    }

    // Synchronized ballistic leap-in gaze & head lead (eyes spot landing point before body arrives)
    const jk = !coreOffline && this.engine?.jumpKinematics?.active ? this.engine.jumpKinematics : null;
    if (jk && Math.abs(jk.lookAhead) > 0.01) {
      const leadAmt = Math.min(1.0, Math.abs(jk.lookAhead));
      lookX = lerp(lookX, jk.lookAhead * 0.42, leadAmt * 0.75);
      lookY = lerp(lookY, jk.phase === "flight" ? 0.14 : 0.06, leadAmt * 0.55);
      headGoalX = lerp(headGoalX, jk.lookAhead * 0.65, leadAmt * 0.78);
      headGoalY = lerp(headGoalY, jk.phase === "flight" ? 0.10 : 0.14, leadAmt * 0.45);
    }

    if (this.overrides.gazeX !== null) {
      lookX = this.overrides.gazeX;
      headGoalX = this.overrides.gazeX;
    }
    if (this.overrides.gazeY !== null) {
      lookY = this.overrides.gazeY;
      headGoalY = this.overrides.gazeY;
    }

    // Precompute frame-level spring targets, then advance all springs on a fixed 120Hz timestep
    let chestPuffGoal = 0;
    if (coreOffline) chestPuffGoal = -0.26;
    else if (this.stateName === "done") chestPuffGoal = 0.28;
    else if (this.stateName === "thinking") chestPuffGoal = -0.36;
    else if (this.stateName === "working") chestPuffGoal = -0.10;
    else if (this.stateName === "sleeping") chestPuffGoal = -0.24;
    else if (this.stateName === "drowsy") chestPuffGoal = -0.14;

    // Head follows the smooth upper-body groove subtly (music) or tilts gently while listening (speech)
    let tiltBase = coreOffline
      ? 0.068 + (coreConvulse > 0 ? Math.sin(this.time * 68.0) * 0.085 * coreConvulse : 0)
      : s.headTiltBias +
        Math.sin(this.time * 0.7) * 0.012 +
        grooveHeadFollow * 0.032 +
        Math.sin(this.time * 0.55) * 0.014 * speechAttend;
    let tiltHeadXGain = coreOffline ? 0.0 : 0.082;
    if (!coreOffline) {
      if (this.stateName === "thinking") {
        // Heavy slow strain sway
        tiltBase += Math.sin(this.time * 0.95) * 0.022;
      } else if (this.stateName === "working") {
        tiltBase += Math.sin(this.time * 2.6) * 0.014;
      } else if (this.stateName === "waiting") {
        // Clear inquisitive puppy head-tilt cadence
        tiltBase = s.headTiltBias + Math.sin(this.time * 1.1) * 0.015;
        tiltHeadXGain = 0.055;
      } else if (this.stateName === "responding") {
        tiltBase += Math.sin(this.time * 2.8) * 0.032;
      } else if (this.stateName === "sleeping") {
        tiltBase = s.headTiltBias + Math.sin(this.time * 0.55) * 0.035;
        tiltHeadXGain = 0.0;
      } else if (this.stateName === "drowsy") {
        tiltBase = s.headTiltBias + Math.sin(this.time * 0.65) * 0.032;
        tiltHeadXGain = 0.050;
      }
      if (peekBlend > 0.001) {
        // Inquisitive sideways peek tilt leaning inward from the monitor border
        tiltBase += peekInward * 0.115 * peekBlend;
      }
      if (jk) {
        tiltBase += jk.lean * 0.085;
      }
    }
    const tiltOverride = this.overrides.headTilt !== null;

    // Hybrid tail motion: completely motionless when coreOffline or headless (except brief shutdown convulsion)
    const audioTailBlend = chassisPoweredOff ? 0 : smoothstep(0.08, 0.28, musicPresence) * smoothstep(0.0, 0.05, audioGate);
    const idleTailKeep = 1.0 - audioTailBlend * 0.80;
    const wagScale = chassisPoweredOff ? 0 : s.tailWagAmp * (1.0 + happyBoost * 0.18) * idleTailKeep;
    const wagSlow = chassisPoweredOff ? 0 : Math.sin(this.tailPhase * 0.5 + 0.7) * 0.020 * s.tailWagAmp * idleTailKeep;
    // Root-led tempo-locked bass bob: root carries main swing, mid/tip add gentle lagging follow-through
    const bassAmp = this._audioTailBob * audioTailBlend;
    const bassWave0 = Math.sin(this._audioGroovePhase);
    const bassWave1 = Math.sin(this._audioGroovePhase - 0.32);
    const bassWave2 = Math.sin(this._audioGroovePhase - 0.64);
    const coreTailSpasm = coreConvulse > 0 ? Math.sin(this.time * 58.0) * 0.095 * coreConvulse : 0;
    // Cohesive tail motion (smooth weighted root-led arc; zero mid-tail squash/stretch)
    const tailActive0 =
      Math.sin(this.tailPhase) * 0.044 * wagScale + wagSlow * 0.45 + bassAmp * (0.090 * bassWave0 - 0.012) + coreTailSpasm;
    const tailActive1 =
      Math.sin(this.tailPhase - 0.28) * 0.062 * wagScale + wagSlow * 0.55 + bassAmp * (0.052 * bassWave1 - 0.007) + coreTailSpasm * 0.7;
    const tailActive2 =
      Math.sin(this.tailPhase - 0.58) * 0.078 * wagScale + wagSlow * 0.65 + bassAmp * (0.040 * bassWave2 - 0.005);

    // Wing posture choreography (mechanical inertia & state-expressive spread/fold for winged characters)
    let wingBase = -breath * 0.022;
    let wingFoldGoal = 0.0;
    if (coreOffline) {
      wingBase = 0.08;
      wingFoldGoal = 0.65;
    } else if (this.stateName === "sleeping") {
      wingBase += 0.075;
      wingFoldGoal = 0.68;
    } else if (this.stateName === "drowsy") {
      wingBase += 0.045;
      wingFoldGoal = 0.35;
    } else if (this.stateName === "thinking") {
      wingBase += 0.024;
      wingFoldGoal = 0.22;
    } else if (this.stateName === "working") {
      wingBase -= 0.010;
      wingFoldGoal = -0.05;
    } else if (this.stateName === "waiting") {
      wingBase -= 0.032 + Math.sin(this.time * 2.2) * 0.012;
      wingFoldGoal = -0.10;
    } else if (this.stateName === "responding") {
      wingBase -= 0.015;
      wingFoldGoal = -0.08;
    } else if (this.stateName === "done") {
      wingBase -= 0.055;
      wingFoldGoal = -0.26;
    } else if (this.stateName === "error") {
      wingBase -= 0.068;
      wingFoldGoal = -0.32;
    }
    const wingLGoal = wingBase - grooveBob * 0.028 + bodySway * 0.012 - (jk ? jk.airLift * 0.14 : 0);
    const wingRGoal = wingBase - grooveBob * 0.028 - bodySway * 0.012 - (jk ? jk.airLift * 0.14 : 0);
    if (jk && jk.airLift > 0.01) {
      wingFoldGoal -= jk.airLift * 0.42;
    }

    const braceAmt = dmgThreat ? dmgThreat.braceAmt : 0;
    const braceSide = dmgThreat ? dmgThreat.braceSide : 0;
    const partSt = dmgFaults?.partStatus || null;
    const armLShorted = Boolean(partSt?.armLShorted);
    const armRShorted = Boolean(partSt?.armRShorted);
    const headShorted = Boolean(partSt?.headShorted);
    const jawShorted = Boolean(partSt?.jawShorted);
    const torsoShorted = Boolean(partSt?.torsoShorted);
    const tailShorted = Boolean(partSt?.tailShorted);
    const scTwitchL = armLShorted ? Math.sin(this.time * 74.0) * 0.075 : 0;
    const scTwitchR = armRShorted ? Math.sin(this.time * 78.0 + 1.3) * 0.075 : 0;
    const fireTwitchL = partSt?.burningArmL ? Math.sin(this.time * 18.0) * 0.025 : 0;
    const fireTwitchR = partSt?.burningArmR ? Math.sin(this.time * 19.5 + 0.9) * 0.025 : 0;

    // Arm posture: relaxed proud posture on `done` + subtle smooth upper-body groove follow (+15% upper-body balance)
    const armStateBias =
      this.stateName === "done"
        ? 0.032
        : this.stateName === "thinking"
        ? -0.024
        : this.stateName === "working"
        ? -0.012
        : 0.0;
    const armScale = this.motionScale.armSwing * aliveMotion;
    const armLHasGuardSprite = Boolean(dmgThreat && dmgThreat.armLGuardPose && dmgThreat.armLGuardPose !== "normal");
    const armRHasGuardSprite = Boolean(dmgThreat && dmgThreat.armRGuardPose && dmgThreat.armRGuardPose !== "normal");
    const armLTremor = dmgFaults && !dmgFaults.armLDisabled && dmgFaults.armLDamageFactor > 0.25 && dmgThreat?.armLGuardAmt > 0.2
      ? Math.sin(this.time * 43.0) * 0.022 * dmgFaults.armLDamageFactor
      : 0;
    const armRTremor = dmgFaults && !dmgFaults.armRDisabled && dmgFaults.armRDamageFactor > 0.25 && dmgThreat?.armRGuardAmt > 0.2
      ? Math.sin(this.time * 47.0 + 1.1) * 0.022 * dmgFaults.armRDamageFactor
      : 0;
    const coreArmSpasmL = coreConvulse > 0 ? Math.sin(this.time * 82.0) * 0.14 * coreConvulse : 0;
    const coreArmSpasmR = coreConvulse > 0 ? Math.sin(this.time * 88.0 + 1.4) * 0.14 * coreConvulse : 0;
    const guardLRot = dmgFaults?.armLDisabled || coreOffline
      ? -0.075 + coreArmSpasmL
      : armLShorted
      ? -0.06 + scTwitchL
      : armLHasGuardSprite
      ? dmgThreat.armLSwapPop * 0.040 - dmgThreat.armLGuardFlash * 0.085 + armLTremor + fireTwitchL
      : dmgThreat
      ? -dmgThreat.armLGuardFlash * 0.08 + armLTremor + fireTwitchL
      : 0;
    const guardRRot = dmgFaults?.armRDisabled || coreOffline
      ? 0.075 - coreArmSpasmR
      : armRShorted
      ? 0.06 - scTwitchR
      : armRHasGuardSprite
      ? -dmgThreat.armRSwapPop * 0.040 + dmgThreat.armRGuardFlash * 0.085 + armRTremor + fireTwitchR
      : dmgThreat
      ? dmgThreat.armRGuardFlash * 0.08 + armRTremor + fireTwitchR
      : 0;
    const jumpArmLift = jk ? jk.airLift * 0.135 : 0;
    const jumpArmLean = jk ? jk.lean * 0.032 : 0;
    // Tuck the screen-facing inner arm gently toward the torso while peeking so arms stay hidden behind the border
    const peekArmLTuck = peekBlend > 0.001 && peekInward > 0 ? 0.16 * peekBlend : 0;
    const peekArmRTuck = peekBlend > 0.001 && peekInward < 0 ? -0.16 * peekBlend : 0;
    const armLBase = (-breath * 0.022 - armStateBias + bodySway * 0.010 - grooveBob * 0.019 + grooveSway * 0.014 - jumpArmLift + jumpArmLean) * armScale * (armLHasGuardSprite ? 0.22 : 1.0) + guardLRot + peekArmLTuck;
    const armRBase = (breath * 0.022 + armStateBias + bodySway * 0.010 + grooveBob * 0.019 + grooveSway * 0.014 + jumpArmLift + jumpArmLean) * armScale * (armRHasGuardSprite ? 0.22 : 1.0) + guardRRot + peekArmRTuck;

    // 6. Blink, Smile Eyelid Arch, & Pseudo-Viseme Jaw/Mouth targets (frozen dead-open when coreOffline)
    const reactSquint = coreOffline ? 0 : reactBrowStrength * this.reaction.squintDelta;
    if (coreOffline) {
      this.blinkValue = 0.0;
    } else {
      this._updateBlink(safeDt, reactSquint);
    }

    const smileArchGoal = coreOffline
      ? 0.0
      : this.stateName === "done"
      ? 1.0
      : this.reaction.kind === "pet_happy" && reactBrowStrength > 0.01
      ? reactBrowStrength * 0.95
      : this.stateName === "idle"
      ? happyBoost * 0.35
      : 0.0;
    this._smoothSmileArch = lerp(this._smoothSmileArch, smileArchGoal, kBrow);

    this.speechViseme.timer = Math.max(0, this.speechViseme.timer - safeDt);
    let jawGoal = coreOffline ? 0.34 + (coreConvulse > 0 ? Math.abs(Math.sin(this.time * 54.0)) * 0.26 * coreConvulse : 0) : s.jawTarget + reactJawStrength * this.reaction.jawBump;
    let mouthWidthGoal = 0.0;
    if (!coreOffline) {
      if (this.stateName === "responding") {
        const baseSpeechJaw = this._computeSpeechJaw(this.time);
        const rawSpeech =
          this.externalAudioAmp === null && this.speechViseme.timer > 0
            ? lerp(baseSpeechJaw, this.speechViseme.jaw, smoothstep(0, 0.08, this.speechViseme.timer))
            : baseSpeechJaw;
        if (this.allowClosedJaw) {
          // Full expressive speech range from calmly closed (-0.48) to clearly open (+1.02)
          jawGoal = lerp(-0.48, 1.02, clamp(rawSpeech, 0, 1));
        } else {
          jawGoal = rawSpeech;
        }
        if (this.externalAudioAmp === null && this.speechViseme.timer > 0) {
          mouthWidthGoal = this.speechViseme.width * smoothstep(0, 0.08, this.speechViseme.timer);
        } else {
          mouthWidthGoal = Math.sin(this.time * 5.2) * 0.040;
        }
      } else if (this.stateName === "error") {
        if (this.allowClosedJaw) {
          // Stern clenched jaw on error (never goofy open smile)
          jawGoal = s.jawTarget;
          mouthWidthGoal = -0.025;
        } else {
          jawGoal = 0.24 + Math.abs(Math.sin(this.time * 7.5)) * 0.10;
          mouthWidthGoal = 0.030;
        }
      } else if (this.stateName === "done") {
        mouthWidthGoal = 0.045;
      } else if (this.stateName === "waiting") {
        mouthWidthGoal = 0.020;
      }
      if (dmgFaults && (dmgFaults.jawSlack > 0.01 || jawShorted) && this.overrides.jaw === null) {
        const jawChatter = jawShorted ? Math.abs(Math.sin(this.time * 42.0)) * 0.24 : 0;
        jawGoal = clamp(jawGoal + dmgFaults.jawSlack * 0.38 + jawChatter, this.allowClosedJaw ? -0.95 : 0.0, 1.05);
      }
    }
    if (this.overrides.jaw !== null) jawGoal = this.overrides.jaw;

    let cornerLiftGoal = 0.0;
    if (coreOffline) {
      cornerLiftGoal = -0.35;
    } else {
      if (this.stateName === "done") cornerLiftGoal = 0.80;
      else if (this.stateName === "waiting") cornerLiftGoal = 0.45;
      else if (this.stateName === "responding") cornerLiftGoal = 0.25;
      else if (this.stateName === "idle") cornerLiftGoal = this.allowClosedJaw ? -0.32 : happyBoost * 0.40;
      else if (this.stateName === "error") cornerLiftGoal = this.allowClosedJaw ? -1.0 : -0.75;
      else if (this.stateName === "thinking") cornerLiftGoal = this.allowClosedJaw ? -0.55 : -0.35;
      else if (this.stateName === "working") cornerLiftGoal = this.allowClosedJaw ? -0.35 : 0.0;
      if (this.reaction.kind === "pet_happy") {
        cornerLiftGoal = clamp(cornerLiftGoal + reactJawStrength * 0.75, -1.0, 1.0);
      } else if (this.reaction.kind === "poke_pelvis" || this.reaction.kind === "startle") {
        cornerLiftGoal = clamp(cornerLiftGoal - reactJawStrength * 0.45, -1.0, 1.0);
      }
    }

    // True reverse acceleration inertia (P2-5):
    //  - analytic 2nd derivative of chest breathing (-sin * omega^2)
    //  - smoothed finite-difference reverse torso acceleration (-ax, -ay) from prior frame kinematics
    const breathOmega = effBreathSpeed * Math.PI * 2;
    const breathInertiaY =
      -Math.sin(this.breathPhase) * effBreathAmp * Math.min(breathOmega * breathOmega * 0.28, 2.8);
    const invTorsoAccX = -this._smoothTorsoAx * 0.018;
    const invTorsoAccY = -this._smoothTorsoAy * 0.020;

    // Fixed 120Hz physics accumulator (epsilon-safe so 60/30/24/15 fps match identically)
    this._physAccum = Math.min(this._physAccum + safeDt, FIXED_PHYSICS_DT * MAX_FIXED_SUBSTEPS);
    let physSteps = 0;
    while (this._physAccum + 1e-9 >= FIXED_PHYSICS_DT && physSteps < MAX_FIXED_SUBSTEPS) {
      this._physAccum = Math.max(0, this._physAccum - FIXED_PHYSICS_DT);
      physSteps++;
    }

    const sp = this.springs;
    const pokeList = this._pokeList;
    for (let step = 0; step < physSteps; step++) {
      // 1) Primary head & chestPuff springs (head tracks wider yaw/pitch while irises stay anti-side-eye clamped)
      sp.headX.stepFixed(headGoalX, FIXED_PHYSICS_DT, physStr);
      sp.headY.stepFixed(headGoalY, FIXED_PHYSICS_DT, physStr);
      sp.chestPuff.stepFixed(chestPuffGoal, FIXED_PHYSICS_DT, 1.0);

      // 2) Head tilt (reads live headX.x)
      const tiltTarget = tiltOverride
        ? this.overrides.headTilt
        : tiltBase + sp.headX.x * tiltHeadXGain;
      sp.headTilt.stepFixed(tiltTarget, FIXED_PHYSICS_DT, physStr);
      if (!tiltOverride) {
        sp.headTilt.x = clamp(sp.headTilt.x, -0.14, 0.14);
      }

      // 3) Recoil & hop-out landing crouch spring
      sp.recoil.stepFixed(0, FIXED_PHYSICS_DT, physStr);
      sp.landingCrouch.stepFixed(0, FIXED_PHYSICS_DT, physStr);

      // 4) Secondary inertial, wing inertia, 3-segment tail FK chain, & mouth/jaw springs
      if (this._hasDorsalFin) {
        sp.dorsalFin.stepFixed(
          -sp.headTilt.v * 0.06 - sp.headX.v * 0.025,
          FIXED_PHYSICS_DT,
          1.0
        );
      }
      if (this._hasHorns) {
        sp.horns.stepFixed(
          -sp.headTilt.v * 0.008 - sp.headX.v * 0.0035,
          FIXED_PHYSICS_DT,
          1.0
        );
      }
      if (this._hasWings) {
        const wingInert = invTorsoAccY * 0.0022 - sp.recoil.v * 0.018;
        sp.wingL.stepFixed(wingLGoal + wingInert, FIXED_PHYSICS_DT, 1.0);
        sp.wingR.stepFixed(wingRGoal + wingInert, FIXED_PHYSICS_DT, 1.0);
        sp.wingFold.stepFixed(wingFoldGoal, FIXED_PHYSICS_DT, 1.0);
      }
      const jumpTailTrail = jk ? -jk.inward * jk.airLift * 0.15 : 0;
      sp.tailSeg0.stepFixed(
        -sp.headX.x * 0.030 - sp.headX.v * 0.014 + invTorsoAccX * 0.008 + jumpTailTrail,
        FIXED_PHYSICS_DT,
        1.0
      );
      sp.tailSeg1.stepFixed(
        sp.tailSeg0.x * 0.78 - sp.tailSeg0.v * 0.030,
        FIXED_PHYSICS_DT,
        1.0
      );
      sp.tailSeg2.stepFixed(
        sp.tailSeg1.x * 0.74 - sp.tailSeg1.v * 0.035,
        FIXED_PHYSICS_DT,
        1.0
      );
      const armImpulse = -sp.headX.v * 0.015 * physStr * this.motionScale.armSwing;
      sp.armL.stepFixed(armLBase + armImpulse, FIXED_PHYSICS_DT, 1.0);
      sp.armR.stepFixed(armRBase + armImpulse, FIXED_PHYSICS_DT, 1.0);
      // Hard anatomical bounds so rapid shock/impact bursts NEVER spin arms 360°!
      sp.armL.x = clamp(sp.armL.x, -0.26, 0.26);
      sp.armR.x = clamp(sp.armR.x, -0.26, 0.26);
      sp.armL.v = clamp(sp.armL.v, -2.8, 2.8);
      sp.armR.v = clamp(sp.armR.v, -2.8, 2.8);
      sp.jaw.stepFixed(jawGoal, FIXED_PHYSICS_DT, 1.0);
      sp.mouthWidth.stepFixed(mouthWidthGoal, FIXED_PHYSICS_DT, 1.0);
      sp.cornerLift.stepFixed(cornerLiftGoal, FIXED_PHYSICS_DT, 1.0);

      // 5) Full-suit synthetic musculature secondary springs (skip completely when disabled, physicsStrength == 0, or settled off-screen in peek)
      if (this.softMuscleEnabled && physStr > 0.001 && !peekSettled) {
        const headVelX = sp.headX.v;
        const headVelY = sp.headY.v;
        const tiltVel = sp.headTilt.v;
        const recoilVel = sp.recoil.v;
        sp.neckSoftX.stepFixed(-headVelX * 1.4 + invTorsoAccX * 0.35, FIXED_PHYSICS_DT, 1.0);
        sp.neckSoftY.stepFixed(-headVelY * 1.2 + breathInertiaY * 0.7 + invTorsoAccY * 0.45, FIXED_PHYSICS_DT, 1.0);

        // Independent L/R chest springs (with opposite roll coupling from tiltVel)
        const chestBaseX = -headVelX * 1.6 - recoilVel * 0.9 + invTorsoAccX * 0.95;
        const chestBaseY = breathInertiaY * 1.85 - recoilVel * 1.2 + invTorsoAccY * 1.05;
        sp.chestLSoftX.stepFixed(chestBaseX, FIXED_PHYSICS_DT, 1.0);
        sp.chestLSoftY.stepFixed(chestBaseY - tiltVel * 2.2, FIXED_PHYSICS_DT, 1.0);
        sp.chestRSoftX.stepFixed(chestBaseX, FIXED_PHYSICS_DT, 1.0);
        sp.chestRSoftY.stepFixed(chestBaseY + tiltVel * 2.2, FIXED_PHYSICS_DT, 1.0);

        sp.absSoftX.stepFixed(-headVelX * 1.1 + invTorsoAccX * 0.75, FIXED_PHYSICS_DT, 1.0);
        sp.absSoftY.stepFixed(breathInertiaY * 1.25 - recoilVel * 0.8 + invTorsoAccY * 0.85, FIXED_PHYSICS_DT, 1.0);
        sp.armLSoftX.stepFixed(-sp.armL.v * 7.5 + invTorsoAccX * 0.45, FIXED_PHYSICS_DT, 1.0);
        sp.armLSoftY.stepFixed(breathInertiaY * 0.8 + invTorsoAccY * 0.55, FIXED_PHYSICS_DT, 1.0);
        sp.armRSoftX.stepFixed(-sp.armR.v * 7.5 + invTorsoAccX * 0.45, FIXED_PHYSICS_DT, 1.0);
        sp.armRSoftY.stepFixed(breathInertiaY * 0.8 + invTorsoAccY * 0.55, FIXED_PHYSICS_DT, 1.0);
        sp.pelvisSoftX.stepFixed(-bodySway * 1.2 + invTorsoAccX * 0.75, FIXED_PHYSICS_DT, 1.0);
        sp.pelvisSoftY.stepFixed(breathInertiaY * 0.7 + invTorsoAccY * 0.80, FIXED_PHYSICS_DT, 1.0);

        // Independent L/R thigh springs
        const thighBaseX = -bodySway * 1.0 + invTorsoAccX * 0.65;
        const thighBaseY = breathInertiaY * 0.55 + invTorsoAccY * 0.70;
        sp.thighLSoftX.stepFixed(thighBaseX, FIXED_PHYSICS_DT, 1.0);
        sp.thighLSoftY.stepFixed(thighBaseY - tiltVel * 1.4, FIXED_PHYSICS_DT, 1.0);
        sp.thighRSoftX.stepFixed(thighBaseX, FIXED_PHYSICS_DT, 1.0);
        sp.thighRSoftY.stepFixed(thighBaseY + tiltVel * 1.4, FIXED_PHYSICS_DT, 1.0);

        // 6) Localized pinpoint poke springs
        for (let i = 0; i < pokeList.length; i++) {
          pokeList[i].sx.stepFixed(0, FIXED_PHYSICS_DT, 1.0);
          pokeList[i].sy.stepFixed(0, FIXED_PHYSICS_DT, 1.0);
        }
      }
    }

    // Clear residual soft-muscle & poke energy when Physics Strength is dialed to 0
    if (this.softMuscleEnabled && physStr <= 0.001) {
      sp.neckSoftX.x = 0; sp.neckSoftX.v = 0;
      sp.neckSoftY.x = 0; sp.neckSoftY.v = 0;
      sp.chestLSoftX.x = 0; sp.chestLSoftX.v = 0;
      sp.chestLSoftY.x = 0; sp.chestLSoftY.v = 0;
      sp.chestRSoftX.x = 0; sp.chestRSoftX.v = 0;
      sp.chestRSoftY.x = 0; sp.chestRSoftY.v = 0;
      sp.absSoftX.x = 0; sp.absSoftX.v = 0;
      sp.absSoftY.x = 0; sp.absSoftY.v = 0;
      sp.armLSoftX.x = 0; sp.armLSoftX.v = 0;
      sp.armLSoftY.x = 0; sp.armLSoftY.v = 0;
      sp.armRSoftX.x = 0; sp.armRSoftX.v = 0;
      sp.armRSoftY.x = 0; sp.armRSoftY.v = 0;
      sp.pelvisSoftX.x = 0; sp.pelvisSoftX.v = 0;
      sp.pelvisSoftY.x = 0; sp.pelvisSoftY.v = 0;
      sp.thighLSoftX.x = 0; sp.thighLSoftX.v = 0;
      sp.thighLSoftY.x = 0; sp.thighLSoftY.v = 0;
      sp.thighRSoftX.x = 0; sp.thighRSoftX.v = 0;
      sp.thighRSoftY.x = 0; sp.thighRSoftY.v = 0;
      for (let i = 0; i < pokeList.length; i++) {
        pokeList[i].sx.x = 0; pokeList[i].sx.v = 0;
        pokeList[i].sy.x = 0; pokeList[i].sy.v = 0;
      }
    }

    const headX = sp.headX.x;
    const headY = sp.headY.x;
    const chestPuff = sp.chestPuff.x;
    const headTilt = tiltOverride ? sp.headTilt.x : clamp(sp.headTilt.x, -0.12, 0.12);
    const recoil = sp.recoil.x;
    const finLag = sp.dorsalFin.x * physStr;
    const tailTwitch = tailShorted ? Math.sin(this.time * 48.0) * 0.065 : 0;
    const tailA0 = clamp(tailActive0 + sp.tailSeg0.x * physStr + tailTwitch, -0.24, 0.24);
    const tailA1 = clamp(tailActive1 + sp.tailSeg1.x * physStr + tailTwitch * 0.7, -0.26, 0.26);
    const tailA2 = clamp(tailActive2 + sp.tailSeg2.x * physStr, -0.28, 0.28);
    const armLRot = clamp(sp.armL.x, -0.26, 0.26);
    const armRRot = clamp(sp.armR.x, -0.26, 0.26);
    const jawOpen = clamp(sp.jaw.x, this.allowClosedJaw ? -0.95 : 0.0, 1.1);
    const mouthWidth = clamp(sp.mouthWidth.x, -0.08, 0.07);
    const cornerLift = clamp(sp.cornerLift.x, -1.0, 1.0);

    const softMul = this.softMuscleEnabled ? physStr * this.softMuscleScale : 0.0;
    const neckSX = clamp(sp.neckSoftX.x * softMul, -9, 9);
    const neckSY = clamp(sp.neckSoftY.x * softMul, -9, 10);
    const chestLSX = clamp(sp.chestLSoftX.x * softMul, -16, 16);
    const chestLSY = clamp(sp.chestLSoftY.x * softMul, -16, 15);
    const chestRSX = clamp(sp.chestRSoftX.x * softMul, -16, 16);
    const chestRSY = clamp(sp.chestRSoftY.x * softMul, -16, 15);
    const absSX = clamp(sp.absSoftX.x * softMul, -16, 16);
    const absSY = clamp(sp.absSoftY.x * softMul, -16, 16);
    const armLSX = clamp(sp.armLSoftX.x * softMul, -14, 14);
    const armLSY = clamp(sp.armLSoftY.x * softMul, -14, 14);
    const armRSX = clamp(sp.armRSoftX.x * softMul, -14, 14);
    const armRSY = clamp(sp.armRSoftY.x * softMul, -14, 14);
    const pelvisSX = clamp(sp.pelvisSoftX.x * softMul, -16, 16);
    const pelvisSY = clamp(sp.pelvisSoftY.x * softMul, -15, 16);
    const thighLSX = clamp(sp.thighLSoftX.x * softMul, -16, 16);
    const thighLSY = clamp(sp.thighLSoftY.x * softMul, -15, 16);
    const thighRSX = clamp(sp.thighRSoftX.x * softMul, -16, 16);
    const thighRSY = clamp(sp.thighRSoftY.x * softMul, -15, 16);

    // 8. Eye glow pulse, speech-reactive boost, rhythm/listening audio pulse & error optic glitch
    let pulse = 1.0 + Math.sin(this.time * s.eyePulseSpeed * Math.PI * 2) * s.eyePulseAmp;
    if (audioGate > 0.001) {
      pulse *= 1.0 + audioMid * 0.18 + audioHigh * 0.14 + audioBeat * 0.22 * rhythmConf;
    }
    let glitchX = 0;
    if (!coreOffline) {
      if (this.stateName === "responding") {
        // Speech-reactive eye glow pulsing cleanly with speech jaw amplitude!
        pulse *= 0.88 + jawOpen * 0.42;
      } else if (this.stateName === "error") {
        // Optic glitch flicker
        const gWave = Math.sin(this.time * 47.0) * Math.sin(this.time * 19.3);
        if (gWave > 0.72) {
          pulse *= 0.35;
          glitchX = (this._rand() - 0.5) * 4.5;
        }
      }
    }

    let pulseL = pulse;
    let pulseR = pulse;
    let glitchXL = glitchX;
    let glitchXR = glitchX;
    const opticLDead = Boolean(dmgFaults && (dmgFaults.opticLBroken || dmgFaults.coreOffline));
    const opticRDead = Boolean(dmgFaults && (dmgFaults.opticRBroken || dmgFaults.coreOffline));

    if (dmgFaults) {
      const fWaveL = Math.sin(this.time * 53.0) * Math.sin(this.time * 23.7);
      const fWaveR = Math.sin(this.time * 49.0 + 1.4) * Math.sin(this.time * 27.1);
      const sharedGlitch = (dmgFaults.opticGlitchTimer > 0 ? 0.32 : 0) + (dmgFaults.shockTimer > 0 ? 0.45 : 0);

      if (!opticLDead && (dmgFaults.opticLFlicker > 0.02 || sharedGlitch > 0)) {
        const probL = clamp(dmgFaults.opticLFlicker * 0.65 + sharedGlitch, 0, 0.92);
        if (fWaveL > 1.0 - probL) {
          pulseL *= 0.14;
          glitchXL += (this._rand() - 0.5) * 6.5;
        } else {
          pulseL *= 1.0 - dmgFaults.opticLFlicker * 0.42;
        }
      }
      if (!opticRDead && (dmgFaults.opticRFlicker > 0.02 || sharedGlitch > 0)) {
        const probR = clamp(dmgFaults.opticRFlicker * 0.65 + sharedGlitch, 0, 0.92);
        if (fWaveR > 1.0 - probR) {
          pulseR *= 0.14;
          glitchXR += (this._rand() - 0.5) * 6.5;
        } else {
          pulseR *= 1.0 - dmgFaults.opticRFlicker * 0.42;
        }
      }
    }

    const sleepyDim = 1.0 - this.sleepyFactor * 0.10;
    // Dying electrical strobe during the first ~0.45s of core shutdown convulsion before snapping permanently pitch black
    const dyingEyeFlash =
      coreConvulse > 0.28 && Math.sin(this.time * 72.0) * Math.sin(this.time * 31.0) > 0.25
        ? coreConvulse * 0.95
        : 0.0;
    const opticLSensorDead = Boolean(dmgCtrl?.components?.optic_l?.broken || headSevered);
    const opticRSensorDead = Boolean(dmgCtrl?.components?.optic_r?.broken || headSevered);
    const eyeIntensityL = opticLDead
      ? (dyingEyeFlash > 0 && !opticLSensorDead ? dyingEyeFlash : 0.05)
      : s.eyeIntensity * pulseL * sleepyDim * this.overrides.eyeGlow;
    const eyeIntensityR = opticRDead
      ? (dyingEyeFlash > 0 && !opticRSensorDead ? dyingEyeFlash : 0.05)
      : s.eyeIntensity * pulseR * sleepyDim * this.overrides.eyeGlow;
    const eyeBloomL = opticLDead ? (dyingEyeFlash > 0 && !opticLSensorDead ? dyingEyeFlash * 0.4 : 0.0) : clamp(0.46 * eyeIntensityL, 0.0, 0.95);
    const eyeBloomR = opticRDead ? (dyingEyeFlash > 0 && !opticRSensorDead ? dyingEyeFlash * 0.4 : 0.0) : clamp(0.46 * eyeIntensityR, 0.0, 0.95);
    const eyeR = dyingEyeFlash > 0 ? 0.35 : s.eyeColor[0];
    const eyeG = dyingEyeFlash > 0 ? 0.92 : s.eyeColor[1];
    const eyeB = dyingEyeFlash > 0 ? 1.0 : s.eyeColor[2];

    // 9. Error recoil micro-shake + localized per-part short-circuit / shock / core-shutdown convulsion tremors
    const coreConvulseShakeX = coreConvulse > 0 ? Math.sin(this.time * 96.0) * 10.5 * coreConvulse : 0;
    const coreConvulseHeadX = coreConvulse > 0 ? Math.sin(this.time * 114.0 + 0.7) * 9.0 * coreConvulse : 0;
    const torsoTremorX = torsoShorted ? Math.sin(this.time * 78.0) * 4.5 : 0;
    const headTremorX = (headShorted ? Math.sin(this.time * 86.0) * 4.2 : 0) + coreConvulseHeadX;
    const shockTremorX =
      dmgFaults && dmgFaults.shockTimer > 0 && !torsoShorted && !headShorted
        ? Math.sin(this.time * 92.0) * (chassisPoweredOff ? 3.8 : 3.0)
        : 0;
    const blastEnv = clamp(this._blastShakeTimer / 0.30, 0, 1);
    const blastShakeX = blastEnv > 0 ? Math.sin(this.time * 108.0) * 18.0 * blastEnv * blastEnv : 0;
    const blastShakeY = blastEnv > 0 ? Math.cos(this.time * 92.0) * 12.0 * blastEnv * blastEnv : 0;
    const shakeX =
      (!coreOffline && this.stateName === "error"
        ? Math.sin(this.time * 38.0) * 5.0 * Math.exp(-this.stateTime * 1.3) + recoil * 5.0 * physStr
        : recoil * 3.2 * physStr) + torsoTremorX + shockTremorX + coreConvulseShakeX + blastShakeX;

    // 10. Apply poses to all layers (zero per-frame closures, Map lookups, or array allocations)
    const L = this._layers;

    // Smooth posture interpolation (completely frozen into powered-down limp posture when coreOffline!)
    const kPosture = kJaw;
    const crouchTarget = coreOffline
      ? 14.0 + (coreConvulse > 0 ? Math.sin(this.time * 64.0) * 6.0 * coreConvulse : 0)
      : (this.stateName === "thinking" ? 6.0 : 0) +
        this.sleepyFactor * 8.0 -
        (this.stateName === "done" ? 5.0 : 0) +
        braceAmt * 12.0 +
        (dmgThreat ? dmgThreat.braceCrouchY : 0);
    this._smoothCrouch = lerp(this._smoothCrouch, crouchTarget, kPosture);

    const armLiftTarget = coreOffline ? 8.0 : this.stateName === "done" ? -3.5 : this.stateName === "thinking" ? 3.0 : 0;
    this._smoothArmLiftY = lerp(this._smoothArmLiftY, armLiftTarget, kPosture);

    const finLiftTarget = coreOffline
      ? 4.0
      : (this.stateName === "done" ? -5.0 : this.stateName === "waiting" ? -3.5 : 0) -
        grooveBob * 4.0 -
        audioHigh * 2.0 * rhythmConf;
    this._smoothFinLiftY = lerp(this._smoothFinLiftY, finLiftTarget, kPosture);

    // Proud double-nod beat on `done` entry (0..1.05s) + smooth state nod/droop targets
    const doneDoubleNod =
      !coreOffline && this.stateName === "done" && this.stateTime < 1.05
        ? Math.sin(this.stateTime * Math.PI * 3.8) * 7.5 * (1.0 - this.stateTime / 1.05)
        : 0;
    const nodTarget =
      (coreOffline
        ? 26.0 + (coreConvulse > 0 ? Math.sin(this.time * 74.0) * 7.5 * coreConvulse : 0)
        : this.stateName === "thinking"
        ? 7.5 + Math.sin(this.breathPhase) * 2.8
        : this.stateName === "working"
        ? 3.0 + Math.sin(this.time * 2.8) * 3.2
        : this.stateName === "waiting"
        ? -2.8 + Math.sin(this.time * 1.2) * 1.8
        : this.stateName === "responding"
        ? Math.sin(this.time * 4.8) * 5.0 * jawOpen
        : this.stateName === "done"
        ? -8.0 + doneDoubleNod
        : this.stateName === "sleeping"
        ? 7.5 + Math.pow(Math.sin(this.time * 0.72) * 0.5 + 0.5, 1.5) * 4.5
        : this.stateName === "drowsy"
        ? 4.0 + Math.sin(this.time * 0.85) * 3.0
        : 0) + (coreOffline ? 0 : braceAmt * 8.5);
    this._smoothNodY = lerp(this._smoothNodY, nodTarget, kPosture);

    // Root: legs_base (feet grounded; includes subtle boxing shoulder-roll sway & lean when guarding)
    const landingCrouchPx = clamp(sp.landingCrouch.x, -20, 48) + (jk ? jk.crouchAmt * 18.0 : 0);
    const hipSwayPx = (bodySway * 7.5 + (coreOffline ? 0 : headX * 5.0) + shakeX * (coreOffline ? 0.52 : 0.35) + grooveSway * 7.6 - (coreOffline ? 0 : braceSide * braceAmt * 22.0)) * this.motionScale.hipSway + blastShakeX * 0.55;
    const crouchPx = (breathSigned * 2.2 + this._smoothCrouch + grooveBob * 4.7 + landingCrouchPx) * this.motionScale.crouch + blastShakeY;
    const recoilLean = recoil * (this._recoilLeanDir || 1) * 0.015 * physStr;
    const torsoLean = coreOffline
      ? recoilLean
      : (bodySway * 0.011 + headX * 0.016 - braceSide * braceAmt * 0.022 + peekInward * 0.036 * peekBlend + (jk ? jk.lean * 0.045 : 0)) * this.motionScale.torsoLean +
        grooveSway * 0.013 +
        (this.stateName === "working" ? Math.sin(this.time * 2.6) * 0.006 * Math.max(0.35, this.motionScale.torsoLean) : 0);

    // Update finite-difference torso kinematics for reverse-acceleration injection on subsequent frames
    if (safeDt > 1e-4) {
      if (this._torsoKinInit) {
        const vx = (hipSwayPx - this._prevTorsoX) / safeDt;
        const vy = (crouchPx - this._prevTorsoY) / safeDt;
        const ax = clamp((vx - this._prevTorsoVx) / safeDt, -650, 650);
        const ay = clamp((vy - this._prevTorsoVy) / safeDt, -650, 650);
        const kAcc = 1 - Math.exp(-14.0 * safeDt);
        this._smoothTorsoAx = lerp(this._smoothTorsoAx, ax, kAcc);
        this._smoothTorsoAy = lerp(this._smoothTorsoAy, ay, kAcc);
        this._prevTorsoVx = vx;
        this._prevTorsoVy = vy;
      } else {
        this._torsoKinInit = true;
      }
      this._prevTorsoX = hipSwayPx;
      this._prevTorsoY = crouchPx;
    }

    const severedMap = dmgFaults?.severedParts || null;
    const legLSev = Boolean(severedMap?.leg_left);
    const legRSev = Boolean(severedMap?.leg_right);

    // Independent L/R leg severance balance & gravity floor-slump physics:
    //   - 0 legs severed: normal grounded stance (smooth recovery on Repair)
    //   - 1 leg severed: gentle limp tilt (~4.8 deg) toward missing leg + slight weight shift onto intact leg
    //   - 2 legs severed: gravity drop (~545px) with damped bounce to rest solidly at floor level
    const targetSlumpY = legLSev && legRSev ? 545.0 : (legLSev || legRSev) ? 30.0 : 0.0;
    const targetSlumpX = legLSev && legRSev ? 0.0 : legLSev ? -18.0 : legRSev ? 18.0 : 0.0;
    const targetSlumpRot = legLSev && legRSev ? 0.048 : legLSev ? 0.084 : legRSev ? -0.084 : 0.0;
    if (legLSev && legRSev) {
      if (this._slumpY < targetSlumpY) {
        this._slumpVy += 2650.0 * safeDt;
        this._slumpY += this._slumpVy * safeDt;
        if (this._slumpY >= targetSlumpY) {
          this._slumpY = targetSlumpY;
          if (this._slumpVy > 220) {
            this._slumpVy = -this._slumpVy * 0.22;
            this.springs.recoil.impulse(1.8);
            this.destruction?.dangling?.impulseAll(2.2);
          } else {
            this._slumpVy = 0;
          }
        }
      } else {
        this._slumpY = lerp(this._slumpY, targetSlumpY, 1 - Math.exp(-12.0 * safeDt));
        this._slumpVy *= Math.exp(-14.0 * safeDt);
      }
    } else {
      const kSlump = 1 - Math.exp(-8.5 * safeDt);
      this._slumpY = lerp(this._slumpY, targetSlumpY, kSlump);
      this._slumpVy = 0;
    }
    const kSlumpPose = 1 - Math.exp(-7.5 * safeDt);
    this._slumpX = lerp(this._slumpX, targetSlumpX, kSlumpPose);
    this._slumpRot = lerp(this._slumpRot, targetSlumpRot, kSlumpPose);
    if (Math.abs(this._slumpY) < 0.05 && targetSlumpY === 0) this._slumpY = 0;
    if (Math.abs(this._slumpX) < 0.05 && targetSlumpX === 0) this._slumpX = 0;
    if (Math.abs(this._slumpRot) < 0.0004 && targetSlumpRot === 0) this._slumpRot = 0;

    const pelvisLayer = L.pelvis;
    const legLLayer = L.legL;
    const legRLayer = L.legR;
    const legsLayer = L.legs;
    const sockets = this.rigConfig.sockets;

    if (pelvisLayer) {
      // Split lower-body hierarchy (Mecha-Shark): pelvis_base is root, leg_left/leg_right track hip sockets
      const px = hipSwayPx + this._slumpX;
      const py = crouchPx + this._slumpY;
      const pr = this._slumpRot;
      const pp = pelvisLayer.pose;
      pp.tx = px; pp.ty = py; pp.rot = pr;
      pp.deformParams[0] = 0; pp.deformParams[1] = 0; pp.deformParams[2] = 0; pp.deformParams[3] = 2.0;
      pp.softJiggle[0] = pelvisSX; pp.softJiggle[1] = pelvisSY; pp.softJiggle[2] = 0; pp.softJiggle[3] = 0;
      this._writePokeImpulse(pp.softImpulse, "pelvis_base", physStr);

      const pivX = pelvisLayer.pivotPx[0];
      const pivY = pelvisLayer.pivotPx[1];
      const cosR = Math.cos(pr);
      const sinR = Math.sin(pr);

      if (legLLayer) {
        const p = legLLayer.pose;
        p.opacity = legLSev ? 0.0 : 1.0;
        const hl = sockets?.hipLeft || [1140, 1472];
        const dx = hl[0] - pivX;
        const dy = hl[1] - pivY;
        p.tx = 0; p.ty = 0; p.rot = 0;
        p.deformParams[0] = px + (dx * cosR - dy * sinR - dx);
        p.deformParams[1] = py + (dx * sinR + dy * cosR - dy);
        p.deformParams[2] = this.legExtendPx;
        p.deformParams[3] = 1.0;
        p.softJiggle[0] = 0; p.softJiggle[1] = 0; p.softJiggle[2] = thighLSX; p.softJiggle[3] = thighLSY;
        this._writePokeImpulse(p.softImpulse, "leg_left", physStr);
      }
      if (legRLayer) {
        const p = legRLayer.pose;
        p.opacity = legRSev ? 0.0 : 1.0;
        const hr = sockets?.hipRight || [612, 1472];
        const dx = hr[0] - pivX;
        const dy = hr[1] - pivY;
        p.tx = 0; p.ty = 0; p.rot = 0;
        p.deformParams[0] = px + (dx * cosR - dy * sinR - dx);
        p.deformParams[1] = py + (dx * sinR + dy * cosR - dy);
        p.deformParams[2] = this.legExtendPx;
        p.deformParams[3] = 1.0;
        p.softJiggle[0] = 0; p.softJiggle[1] = 0; p.softJiggle[2] = thighRSX; p.softJiggle[3] = thighRSY;
        this._writePokeImpulse(p.softImpulse, "leg_right", physStr);
      }
    } else if (legsLayer) {
      const p = legsLayer.pose;
      p.tx = 0; p.ty = 0; p.rot = 0;
      p.deformParams[0] = hipSwayPx; p.deformParams[1] = crouchPx; p.deformParams[2] = this.legExtendPx; p.deformParams[3] = 0;
      p.softJiggle[0] = pelvisSX; p.softJiggle[1] = pelvisSY; p.softJiggle[2] = thighLSX; p.softJiggle[3] = thighLSY;
      p.softJiggleAux[0] = thighRSX; p.softJiggleAux[1] = thighRSY; p.softJiggleAux[2] = 0; p.softJiggleAux[3] = 0;
      this._writePokeImpulse(p.softImpulse, "legs_base", physStr);
    }

    // Tail: root-led hybrid armored arc + 3-segment FK follow-through + floor-contact upward curl when legless
    const floorSlumpRatio = clamp((this._slumpY - 40.0) / 505.0, 0, 1);
    const tailLayer = L.tail;
    if (tailLayer) {
      const p = tailLayer.pose;
      p.opacity = severedMap?.tail_back ? 0.0 : 1.0;
      p.tx = pelvisLayer ? 0 : hipSwayPx;
      p.ty = (pelvisLayer ? 0 : crouchPx) - 44.0 * floorSlumpRatio;
      // Rotate & curl tail upward along the floor line when both legs are severed so tip never clips below window
      p.rot = tailA0 * 0.85 - 0.46 * floorSlumpRatio;
      p.deformParams[0] = clamp(tailA0 - 0.14 * floorSlumpRatio, -0.44, 0.28);
      p.deformParams[1] = clamp(tailA1 - 0.16 * floorSlumpRatio, -0.44, 0.28);
      p.deformParams[2] = clamp(tailA2 - 0.14 * floorSlumpRatio, -0.44, 0.28);
      p.deformParams[3] = 0;
    }

    // Torso: welded to pelvis_base (or legs_base) + chestPuff + independent L/R chest, abs, and groin soft-muscle jiggle
    const torsoLayer = L.torso;
    if (torsoLayer) {
      const p = torsoLayer.pose;
      p.tx = pelvisLayer ? 0 : hipSwayPx;
      p.ty = pelvisLayer ? 0 : crouchPx;
      p.rot = 0;
      p.deformParams[0] = breath; p.deformParams[1] = torsoLean; p.deformParams[2] = chestPuff; p.deformParams[3] = 0;
      p.softJiggle[0] = chestLSX; p.softJiggle[1] = chestLSY; p.softJiggle[2] = absSX; p.softJiggle[3] = absSY;
      p.softJiggleAux[0] = chestRSX; p.softJiggleAux[1] = chestRSY; p.softJiggleAux[2] = 0; p.softJiggleAux[3] = 0;
      p.pelvisSoft[0] = pelvisSX; p.pelvisSoft[1] = pelvisSY;
      this._writePokeImpulse(p.softImpulse, "torso_base", physStr);
    }

    // Arms: track exact deformed shoulder socket points on torso_base + proud `done` shoulder lift
    const shLPt = sockets?.shoulderLeft;
    const shRPt = sockets?.shoulderRight;
    const nkPt = sockets?.neck;
    const defOut = this._torsoDefOut;

    let shLX = 0, shLY = 0, shRX = 0, shRY = 0;
    if (torsoLayer) {
      evalTorsoDeformInto(shLPt ? shLPt[0] : 1226, shLPt ? shLPt[1] : 631, torsoLayer, breath, torsoLean, chestPuff, defOut);
      shLX = defOut[0]; shLY = defOut[1];
      evalTorsoDeformInto(shRPt ? shRPt[0] : 526, shRPt ? shRPt[1] : 631, torsoLayer, breath, torsoLean, chestPuff, defOut);
      shRX = defOut[0]; shRY = defOut[1];
    }

    const selfAidAction = dmgFaults?.selfAidAction || "none";
    const selfAidSide = dmgFaults?.selfAidSide || null;
    const selfAidPhase = dmgFaults?.selfAidPhase || 0;
    let selfAidRot = 0;
    let selfAidTy = 0;
    if (selfAidAction === "brush_off") {
      selfAidRot = Math.sin(selfAidPhase) * 0.095;
      selfAidTy = Math.cos(selfAidPhase) * 5.0;
    } else if (selfAidAction === "pat_fire") {
      selfAidRot = Math.sin(selfAidPhase) * 0.070;
      selfAidTy = Math.abs(Math.sin(selfAidPhase)) * 7.5;
    } else if (selfAidAction === "plug_leak") {
      selfAidRot = Math.sin(selfAidPhase) * 0.015;
    }

    const armLLayer = L.armL;
    if (armLLayer) {
      const p = armLLayer.pose;
      p.opacity = severedMap?.arm_left ? 0.0 : 1.0;
      const canSteerL = Boolean(dmgThreat && !dmgFaults?.armLDisabled && !dmgFaults?.armLSevered && !coreOffline && !headSevered && !armLShorted);
      // Clean distortion-free rigid guard rotation anchored to collarbone seam (0px collarbone gap, 0% warp)
      const armLDroopY = dmgFaults?.armLDisabled || coreOffline || headSevered ? 12.0 : 0.0;
      p.tx = shLX + (canSteerL ? dmgThreat.armLTx : 0);
      p.ty = shLY + this._smoothArmLiftY + armLDroopY + (canSteerL ? dmgThreat.armLTy + (selfAidSide === "left" ? selfAidTy : 0) : 0);
      p.rot = clamp(
        (armLHasGuardSprite ? clamp(armLRot * 0.45, -0.05, 0.05) : armLRot) +
          (canSteerL ? dmgThreat.armLRot + (selfAidSide === "left" ? selfAidRot : 0) : 0),
        -0.32,
        0.32
      );
      p.deformParams[0] = clamp(sp.armL.v * 0.055 * physStr * this.motionScale.armLag * (armLHasGuardSprite ? 0.16 : 1.0), -0.16, 0.16);
      p.deformParams[1] = 0; p.deformParams[2] = 0; p.deformParams[3] = 0;
      p.softJiggle[0] = armLSX; p.softJiggle[1] = armLSY; p.softJiggle[2] = 0; p.softJiggle[3] = 0;
      this._writePokeImpulse(p.softImpulse, "arm_left", physStr);
    }
    const armRLayer = L.armR;
    if (armRLayer) {
      const p = armRLayer.pose;
      p.opacity = severedMap?.arm_right ? 0.0 : 1.0;
      const canSteerR = Boolean(dmgThreat && !dmgFaults?.armRDisabled && !dmgFaults?.armRSevered && !coreOffline && !headSevered && !armRShorted);
      const armRDroopY = dmgFaults?.armRDisabled || coreOffline || headSevered ? 12.0 : 0.0;
      p.tx = shRX + (canSteerR ? dmgThreat.armRTx : 0);
      p.ty = shRY + this._smoothArmLiftY + armRDroopY + (canSteerR ? dmgThreat.armRTy + (selfAidSide === "right" ? selfAidTy : 0) : 0);
      p.rot = clamp(
        (armRHasGuardSprite ? clamp(armRRot * 0.45, -0.05, 0.05) : armRRot) +
          (canSteerR ? dmgThreat.armRRot + (selfAidSide === "right" ? selfAidRot : 0) : 0),
        -0.32,
        0.32
      );
      p.deformParams[0] = clamp(sp.armR.v * 0.055 * physStr * this.motionScale.armLag * (armRHasGuardSprite ? 0.16 : 1.0), -0.16, 0.16);
      p.deformParams[1] = 0; p.deformParams[2] = 0; p.deformParams[3] = 0;
      p.softJiggle[0] = armRSX; p.softJiggle[1] = armRSY; p.softJiggle[2] = 0; p.softJiggle[3] = 0;
      this._writePokeImpulse(p.softImpulse, "arm_right", physStr);
    }

    // Head base & neck collar: head follows upper body naturally without dropping abruptly on bass kicks
    const parallaxX = headX * 16.0;
    const parallaxY = headY * 9.5;
    const headTx = clamp(parallaxX * 0.52, -9.5, 9.5) + shakeX * 0.65 + headTremorX;
    const headTy = clamp(parallaxY * 0.42, -6.5, 6.5) + this._smoothNodY - recoil * 4.0 * physStr;

    let nkX = 0, nkY = 0;
    if (torsoLayer) {
      evalTorsoDeformInto(nkPt ? nkPt[0] : 876, nkPt ? nkPt[1] : 480, torsoLayer, breath, torsoLean, chestPuff, defOut);
      nkX = defOut[0]; nkY = defOut[1];
    }
    const neckLayer = L.neck;
    if (neckLayer) {
      const p = neckLayer.pose;
      p.tx = nkX + shakeX * 0.2; p.ty = nkY; p.rot = torsoLean * 0.35;
      p.deformParams[0] = headTx; p.deformParams[1] = headTy; p.deformParams[2] = headTilt; p.deformParams[3] = 0;
      p.softJiggle[0] = neckSX; p.softJiggle[1] = neckSY; p.softJiggle[2] = 0; p.softJiggle[3] = 0;
      this._writePokeImpulse(p.softImpulse, "neck_collar", physStr);
    }

    const headLayer = L.head;
    if (headLayer) {
      const p = headLayer.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = headTx; p.ty = headTy; p.rot = headTilt; p.blush = headSevered ? 0.0 : this.blushFactor;
    }

    // Wings: welded to torso_base upper-back sockets + mechanical flap inertia & fold
    const wingLLayer = L.wingL;
    const wingRLayer = L.wingR;
    if (wingLLayer || wingRLayer) {
      const wLPt = sockets?.wingLeft;
      const wRPt = sockets?.wingRight;
      let wLX = 0, wLY = 0, wRX = 0, wRY = 0;
      if (torsoLayer) {
        if (wLPt) {
          evalTorsoDeformInto(wLPt[0], wLPt[1], torsoLayer, breath, torsoLean, chestPuff, defOut);
          wLX = defOut[0]; wLY = defOut[1];
        }
        if (wRPt) {
          evalTorsoDeformInto(wRPt[0], wRPt[1], torsoLayer, breath, torsoLean, chestPuff, defOut);
          wRX = defOut[0]; wRY = defOut[1];
        }
      }
      const wFold = clamp(sp.wingFold.x, -0.45, 0.85);
      if (wingLLayer) {
        const p = wingLLayer.pose;
        const flap = clamp(sp.wingL.x * physStr, -0.16, 0.16);
        const tipLag = clamp(sp.wingL.v * 0.045 * physStr, -0.10, 0.10);
        p.tx = wLX; p.ty = wLY; p.rot = flap * 0.42;
        p.deformParams[0] = flap * 0.72; p.deformParams[1] = tipLag; p.deformParams[2] = wFold; p.deformParams[3] = 1.0;
      }
      if (wingRLayer) {
        const p = wingRLayer.pose;
        const flap = clamp(sp.wingR.x * physStr, -0.16, 0.16);
        const tipLag = clamp(sp.wingR.v * 0.045 * physStr, -0.10, 0.10);
        p.tx = wRX; p.ty = wRY; p.rot = -flap * 0.42;
        p.deformParams[0] = flap * 0.72; p.deformParams[1] = tipLag; p.deformParams[2] = wFold; p.deformParams[3] = -1.0;
      }
    }

    // Dorsal fin / Horns: counter-parallax behind skull
    const finLayer = L.fin;
    if (finLayer) {
      const p = finLayer.pose;
      p.opacity = headSevered || severedMap?.dorsal_fin ? 0.0 : 1.0;
      p.tx = -parallaxX * 0.34;
      p.ty = -parallaxY * 0.22 + this._smoothFinLiftY;
      p.rot = clamp(finLag, -0.13, 0.13);
    }
    const hornsLayer = L.horns;
    if (hornsLayer) {
      const p = hornsLayer.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = -parallaxX * 0.16;
      p.ty = -parallaxY * 0.10;
      p.rot = clamp(sp.horns.x * physStr, -0.024, 0.024);
    }

    // Mouth inner & Jaw lower: locked cheek hinges + expressive jaw speech drop + pseudo-viseme width & corner lift (P2-7)
    const jawDrop = this.rigConfig.jawDropPx;
    const mouthDropPx = jawDrop?.mouthInner ?? 22.0;
    const jawDropPx = jawDrop?.jawLower ?? 32.0;
    const mouthLayer = L.mouth;
    if (mouthLayer) {
      const p = mouthLayer.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = parallaxX * 0.04; p.ty = parallaxY * 0.04; p.sy = 1.0;
      p.intensity = 1.0;
      p.deformParams[0] = jawOpen; p.deformParams[1] = mouthDropPx; p.deformParams[2] = mouthWidth; p.deformParams[3] = cornerLift;
    }
    const jawLayer = L.jaw;
    if (jawLayer) {
      const p = jawLayer.pose;
      p.opacity = headSevered || severedMap?.jaw_lower ? 0.0 : 1.0;
      p.tx = parallaxX * 0.04; p.ty = parallaxY * 0.04; p.rot = 0;
      p.deformParams[0] = jawOpen; p.deformParams[1] = jawDropPx; p.deformParams[2] = mouthWidth; p.deformParams[3] = cornerLift;
    }

    // Yaw-coupled perspective foreshortening (far eye/brow compresses smoothly while keeping sclera bleed inside head_base cutouts)
    const yawCfg = this.rigConfig.yawForeshorten;
    const scleraParallax = yawCfg?.scleraParallax ?? 0.12;
    const scleraShrink = yawCfg?.scleraShrink ?? 0.020;
    const scleraExpand = yawCfg?.scleraExpand ?? 0.015;
    const scleraFarParallaxDamp = yawCfg?.scleraFarParallaxDamp ?? 0.095;
    const irisShrink = yawCfg?.irisShrink ?? 0.095;
    const irisExpand = yawCfg?.irisExpand ?? 0.020;
    const browParallax = yawCfg?.browParallax ?? 0.38;
    const browParallaxY = yawCfg?.browParallaxY ?? 0.25;
    const browShrink = yawCfg?.browShrink ?? 0.105;
    const browExpand = yawCfg?.browExpand ?? 0.030;
    const browFarParallaxDamp = yawCfg?.browFarParallaxDamp ?? 0.09;

    const yaw = clamp(headX, -1, 1);
    const farL = Math.max(0, yaw);   // Looking screen-right (+yaw): L eye/brow (screen-right) is farther
    const farR = Math.max(0, -yaw);  // Looking screen-left (-yaw): R eye/brow (screen-left) is farther

    // Eye sockets (sclera masks)
    const scleraL = L.scleraL;
    if (scleraL) {
      const p = scleraL.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = parallaxX * (scleraParallax - farL * scleraFarParallaxDamp);
      p.ty = parallaxY * 0.15;
      p.sx = 1.0 - farL * scleraShrink + farR * scleraExpand;
    }
    const scleraR = L.scleraR;
    if (scleraR) {
      const p = scleraR.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = parallaxX * (scleraParallax - farR * scleraFarParallaxDamp);
      p.ty = parallaxY * 0.15;
      p.sx = 1.0 - farR * scleraShrink + farL * scleraExpand;
    }

    // Glowing Irises (clipped to eye_sclera_* in fragment shader; dead optics turn pitch black!)
    const irisCfg = this.rigConfig.irisTravelPx;
    const baseIrisX = clamp(lookX * (irisCfg?.x ?? 14.0), irisCfg?.clampX?.[0] ?? -13, irisCfg?.clampX?.[1] ?? 13);
    const irisX = baseIrisX + glitchX;
    const irisY = clamp(lookY * (irisCfg?.y ?? 9.0), irisCfg?.clampY?.[0] ?? -7, irisCfg?.clampY?.[1] ?? 9);
    const irisScale = coreOffline
      ? 1.0
      : this.stateName === "error"
      ? this.allowClosedJaw ? 0.84 : 0.93
      : this.stateName === "waiting"
      ? 1.05
      : this.stateName === "done"
      ? 1.04
      : this.stateName === "thinking"
      ? this.allowClosedJaw ? 0.92 : 0.96
      : this.allowClosedJaw && this.stateName === "idle"
      ? 0.96
      : 1.0;

    const irisL = L.irisL;
    if (irisL) {
      const p = irisL.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = opticLDead ? 0 : baseIrisX + glitchXL;
      p.ty = opticLDead ? 0 : irisY;
      p.sx = irisScale * (1.0 - farL * irisShrink + farR * irisExpand);
      p.sy = irisScale;
      if (opticLDead) {
        p.tint[0] = 0.02; p.tint[1] = 0.024; p.tint[2] = 0.032;
      } else {
        p.tint[0] = eyeR; p.tint[1] = eyeG; p.tint[2] = eyeB;
      }
      p.intensity = eyeIntensityL;
      p.bloom = headSevered ? 0.0 : eyeBloomL;
    }
    const irisR = L.irisR;
    if (irisR) {
      const p = irisR.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = opticRDead ? 0 : baseIrisX + glitchXR;
      p.ty = opticRDead ? 0 : irisY;
      p.sx = irisScale * (1.0 - farR * irisShrink + farL * irisExpand);
      p.sy = irisScale;
      if (opticRDead) {
        p.tint[0] = 0.02; p.tint[1] = 0.024; p.tint[2] = 0.032;
      } else {
        p.tint[0] = eyeR; p.tint[1] = eyeG; p.tint[2] = eyeB;
      }
      p.intensity = eyeIntensityR;
      p.bloom = headSevered ? 0.0 : eyeBloomR;
    }

    // Armored Eyelid shutters (keep destroyed optics visibly open & pitch black instead of hiding behind normal blinks)
    const eyelidSlidePx = this.rigConfig.eyelidSlidePx ?? -32.0;
    const lidSlideY = (1.0 - clamp(this.blinkValue, 0, 1)) * eyelidSlidePx;
    const lidOpacity = headSevered ? 0.0 : (this.blinkValue > 0.015 ? 1.0 : 0.0);
    const hideBlinkOnDead = this.stateName !== "sleeping" && this.stateName !== "drowsy";
    const lidL = L.lidL;
    if (lidL) {
      const p = lidL.pose;
      p.tx = 0; p.ty = lidSlideY; p.opacity = headSevered || (opticLDead && hideBlinkOnDead) ? 0.0 : lidOpacity;
      p.deformParams[0] = this._smoothSmileArch; p.deformParams[1] = 0; p.deformParams[2] = 0; p.deformParams[3] = 0;
    }
    const lidR = L.lidR;
    if (lidR) {
      const p = lidR.pose;
      p.tx = 0; p.ty = lidSlideY; p.opacity = headSevered || (opticRDead && hideBlinkOnDead) ? 0.0 : lidOpacity;
      p.deformParams[0] = this._smoothSmileArch; p.deformParams[1] = 0; p.deformParams[2] = 0; p.deformParams[3] = 0;
    }

    // Brows: frozen neutral-slack when coreOffline; otherwise state/mood/reaction driven
    const happyBrowBias = coreOffline ? 0 : this.stateName === "idle" ? -happyBoost * (this.allowClosedJaw ? 0.06 : 0.18) : 0;
    const baseMood =
      this.overrides.brow !== null
        ? this.overrides.brow
        : coreOffline
        ? 0.0
        : s.browAngle + happyBrowBias + reactBrowStrength * this.reaction.browDelta + braceAmt * 0.42;

    // Asymmetric strain: in `thinking`, left brow drops; `waiting` stays bright and symmetric
    const thinkAsym =
      this.overrides.brow === null && !coreOffline
        ? this.stateName === "thinking"
          ? 0.24
          : 0.0
        : 0.0;
    const asym = coreOffline ? 0 : thinkAsym + reactBrowStrength * this.reaction.browAsym;

    const browL = L.browL;
    const browR = L.browR;
    const hasBrowRidge = browL?.deformMode === 9 || browR?.deformMode === 9;

    // Eyelid/brow coupling (normalizes past idleEyelidBase dead-zone)
    const lidCloseNorm = coreOffline
      ? 0.35
      : clamp(
          (this.blinkValue - this.idleEyelidBase) / Math.max(0.25, 1.0 - this.idleEyelidBase),
          0,
          1
        );
    const browSmileArch = coreOffline ? 0.0 : clamp(this._smoothSmileArch, 0, 1);
    const browLidPress = clamp(lidCloseNorm * (1.0 - browSmileArch * 0.65), 0, 1);
    const rigidLidPressY = !coreOffline && !hasBrowRidge ? browLidPress * this.motionScale.browLidPressPx : 0;

    const speechBrowLift =
      !coreOffline && this.stateName === "responding" && !hasBrowRidge && this.motionScale.browRot > 1.2
        ? -Math.max(0, jawOpen) * 4.2
        : 0;
    const browBaseY = coreOffline
      ? 2.0
      : hasBrowRidge
      ? clamp(
          (this.overrides.brow !== null ? Math.max(0, baseMood) * 2.5 : Math.max(0, s.browOffsetY * this.engine.canvasHeight)) +
            Math.max(0, lookY) * 0.8 +
            this.sleepyFactor * 0.8,
          0.0,
          this.motionScale.browMaxDownPx
        )
      : clamp(
          (this.overrides.brow !== null ? baseMood * 7.0 : s.browOffsetY * this.engine.canvasHeight) +
            lookY * 2.0 -
            Math.max(0, jawOpen) * 2.0 +
            speechBrowLift +
            rigidLidPressY +
            this.sleepyFactor * 1.5,
          -12.0,
          this.motionScale.browMaxDownPx
        );

    const browRotGain = 0.17 * this.motionScale.browRot;
    const browLRot = -(baseMood + asym) * browRotGain;
    const browRRot = (baseMood - asym * 0.55) * browRotGain;
    const asymDropL = this.motionScale.browMaxDownPx < 4.0 ? asym * 2.2 : asym * 6.5;
    const asymLiftR = hasBrowRidge ? 0.0 : asym * 3.5;

    const ridgeLookMood = !coreOffline && hasBrowRidge ? lookY * 0.22 : 0;
    const ridgeSpeechMood =
      !coreOffline && hasBrowRidge && this.stateName === "responding" ? -Math.max(0, jawOpen) * 0.28 : 0;

    const browLDmg = dmgFaults ? dmgFaults.browLDamage : 0;
    const browRDmg = dmgFaults ? dmgFaults.browRDamage : 0;
    if (browL) {
      const p = browL.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = parallaxX * (browParallax - farL * browFarParallaxDamp);
      p.ty = Math.min(this.motionScale.browMaxDownPx + 3.0, parallaxY * browParallaxY + browBaseY + asymDropL + browLDmg * 2.5);
      p.sx = 1.0 - farL * browShrink + farR * browExpand;
      p.rot = browLRot - browLDmg * 0.09;
      if (browL.deformMode === 9) {
        p.deformParams[0] = clamp(baseMood + asym + ridgeLookMood + ridgeSpeechMood, -1.4, 1.5);
        p.deformParams[1] = browLidPress;
        p.deformParams[2] = browSmileArch;
        p.deformParams[3] = 1.0 + this.motionScale.browLOuterDropPx;
      }
    }
    if (browR) {
      const p = browR.pose;
      p.opacity = headSevered ? 0.0 : 1.0;
      p.tx = parallaxX * (browParallax - farR * browFarParallaxDamp);
      p.ty = Math.min(this.motionScale.browMaxDownPx + 3.0, parallaxY * browParallaxY + browBaseY - asymLiftR + browRDmg * 2.5);
      p.sx = 1.0 - farR * browShrink + farL * browExpand;
      p.rot = browRRot + browRDmg * 0.09;
      if (browR.deformMode === 9) {
        p.deformParams[0] = clamp(baseMood - asym * 0.55 + ridgeLookMood + ridgeSpeechMood, -1.4, 1.5);
        p.deformParams[1] = browLidPress;
        p.deformParams[2] = browSmileArch;
        p.deformParams[3] = -(1.0 + this.motionScale.browROuterDropPx);
      }
    }

    // 11. Track actual rendered pose-delta visual speed for LTPO-style adaptive 120 fps boost
    if (safeDt >= 0.003) {
      const wingLVal = this._hasWings ? clamp(sp.wingL.x * physStr, -0.16, 0.16) : 0;
      const wingRVal = this._hasWings ? clamp(sp.wingR.x * physStr, -0.16, 0.16) : 0;
      let softSum =
        Math.abs(chestLSX) + Math.abs(chestLSY) +
        Math.abs(chestRSX) + Math.abs(chestRSY) +
        Math.abs(absSX) + Math.abs(absSY) +
        Math.abs(pelvisSX) + Math.abs(pelvisSY) +
        Math.abs(thighLSX) + Math.abs(thighLSY) +
        Math.abs(thighRSX) + Math.abs(thighRSY);
      if (this.softMuscleEnabled && physStr > 0.001) {
        const pokeMul = physStr * this.softMuscleScale;
        for (let i = 0; i < pokeList.length; i++) {
          softSum += (Math.abs(pokeList[i].sx.x) + Math.abs(pokeList[i].sy.x)) * pokeMul;
        }
      }

      if (this._motionInit) {
        const invDt = 1.0 / safeDt;
        const tailLenScale = (this.rigConfig.tail?.segLength || 300) / 300;
        const tailSpeed =
          (Math.abs(tailA0 - this._mpTail0) * 230 +
            Math.abs(tailA1 - this._mpTail1) * 270 +
            Math.abs(tailA2 - this._mpTail2) * 310) *
          tailLenScale *
          invDt;
        const headSpeed =
          (Math.hypot(headTx - this._mpHeadX, headTy - this._mpHeadY) * 1.45 +
            Math.abs(headTilt - this._mpHeadTilt) * 240 +
            Math.hypot(irisX - this._mpIrisX, irisY - this._mpIrisY) * 1.15) *
          invDt;
        const jawSpeed = Math.abs(jawOpen - this._mpJaw) * 75 * invDt;
        const limbSpeed =
          ((Math.abs(armLRot - this._mpArmL) + Math.abs(armRRot - this._mpArmR)) * 320 +
            (Math.abs(wingLVal - this._mpWingL) + Math.abs(wingRVal - this._mpWingR)) * 420) *
          invDt;
        const bodySpeed = Math.hypot(hipSwayPx - this._mpHipX, crouchPx - this._mpCrouchY) * invDt;
        const softSpeed = Math.abs(softSum - this._mpSoftSum) * invDt;

        const peak = Math.max(
          tailSpeed,
          headSpeed,
          jawSpeed * 1.15,
          limbSpeed,
          bodySpeed * 1.6,
          softSpeed * 0.45
        );
        const rawMotion =
          peak + (headSpeed + jawSpeed + limbSpeed + bodySpeed + tailSpeed * 0.35) * 0.20;

        // Asymmetric envelope: fast attack rejects 1-frame glitches, slow release bridges sine turnarounds
        const alpha =
          rawMotion > this._motionEnv
            ? 1 - Math.exp(-12.5 * safeDt)
            : 1 - Math.exp(-1.45 * safeDt);
        this._motionEnv = lerp(this._motionEnv, rawMotion, alpha);

        // Schmitt-trigger hysteresis prevents 60 <-> 120 ping-pong on borderline motion
        if (this._motionHigh) {
          if (this._motionEnv < 150) this._motionHigh = false;
        } else if (this._motionEnv >= 205) {
          this._motionHigh = true;
        }
      } else {
        this._motionInit = true;
      }

      this._mpTail0 = tailA0;
      this._mpTail1 = tailA1;
      this._mpTail2 = tailA2;
      this._mpHeadX = headTx;
      this._mpHeadY = headTy;
      this._mpHeadTilt = headTilt;
      this._mpIrisX = irisX;
      this._mpIrisY = irisY;
      this._mpJaw = jawOpen;
      this._mpArmL = armLRot;
      this._mpArmR = armRRot;
      this._mpWingL = wingLVal;
      this._mpWingR = wingRVal;
      this._mpHipX = hipSwayPx;
      this._mpCrouchY = crouchPx;
      this._mpSoftSum = softSum;
    }

    // 12. Step 2D WebGL2 Particle VFX system (reuse ctx object to avoid per-frame GC)
    if (this.engine.vfx) {
      const vc = this._vfxCtx;
      vc.state = coreOffline ? "offline" : this.stateName;
      const dmgHeat = dmgFaults ? Math.floor(dmgFaults.overheatBoost) : 0;
      vc.overheatTier = coreOffline
        ? Math.max(coreConvulse > 0 ? 3 : 1, Math.min(2, dmgHeat))
        : Math.max(this.overheatTier, dmgHeat);
      vc.overheatScale = coreOffline ? (coreConvulse > 0 ? 1.0 : 0.55) : dmgHeat > this.overheatTier ? 0.85 : this.overheatVfxScale;
      this.engine.vfx.update(safeDt, vc);
    }
  }

  /**
   * Zero-allocation motion detector for LTPO-style adaptive 120 fps boost.
   * Driven by actual rendered character pose displacement speed (with attack/release envelope
   * and Schmitt hysteresis), active touch reactions, and state transition crossfades.
   */
  isHighMotion() {
    if (this.reaction.timer > 0 || this.stateTime < 1.15) return true;
    if (
      this.destruction?.enabled &&
      (this.destruction.threat.visionActive ||
        this.destruction.threat.blindGuardActive ||
        this.destruction.threat.blindReactionPending ||
        this.destruction.threat.armLGuardAmt > 0.02 ||
        this.destruction.threat.armRGuardAmt > 0.02 ||
        this.destruction.faults.shockTimer > 0 ||
        this.destruction.faults.coreShutdownConvulseTimer > 0 ||
        this.destruction.faults.shortCircuitStunTimer > 0 ||
        this.destruction.faults.partStatus?.anyFire ||
        this.destruction.faults.partStatus?.anyShorted ||
        this.destruction.faults.selfAidAction !== "none" ||
        this.destruction.debris?.hasMovingDebris() ||
        this.destruction.ordnance?.hasActiveOrdnance() ||
        this.destruction.dangling?.hasMovingCables() ||
        Math.abs(this._slumpVy) > 5.0 ||
        this.destruction.faults.opticGlitchTimer > 0 ||
        this.destruction.getHitstopActive())
    ) {
      return true;
    }
    return this._motionHigh;
  }
}
