/**
 * destruction-status.js — Zero-dependency MDS-inspired per-part status effect engine
 * for Agent Companion Destruction Mode (`short_circuit`, `fire`, `oil_leak`).
 *
 * Every destructible body part (`head_base`, `brow_l`, `brow_r`, `jaw_lower`, `neck_collar`,
 * `torso_base`, `arm_left`, `arm_right`, `legs_base`, `tail_back`, `dorsal_fin`) tracks its
 * own independent heat level and active status instances so electrical shorts, fires, and
 * fluid leaks occur, tick, and interact per part instead of globally stunning the whole body.
 */

const _statusDefs = new Map();

export function registerStatusEffect(def) {
  if (!def || typeof def.id !== "string" || !def.id) {
    throw new Error("StatusEffect definition requires a non-empty string id");
  }
  const frozen = Object.freeze({
    id: def.id,
    name: def.name || def.id,
    onApply: typeof def.onApply === "function" ? def.onApply : null,
    tick: typeof def.tick === "function" ? def.tick : () => true,
  });
  _statusDefs.set(frozen.id, frozen);
  return frozen;
}

export function getStatusEffect(id) {
  return _statusDefs.get(id) || null;
}

export function listStatusEffects() {
  return Array.from(_statusDefs.values());
}

/**
 * Anatomical part connection graph for gradual MDS-style heat/fire conduction and
 * cross-effect interactions (e.g., short-circuit spark igniting an adjacent oil leak).
 */
export const PART_ADJACENCY = Object.freeze({
  head_base: Object.freeze(["brow_l", "brow_r", "jaw_lower", "dorsal_fin", "neck_collar"]),
  brow_l: Object.freeze(["head_base"]),
  brow_r: Object.freeze(["head_base"]),
  jaw_lower: Object.freeze(["head_base", "neck_collar"]),
  dorsal_fin: Object.freeze(["head_base"]),
  neck_collar: Object.freeze(["head_base", "jaw_lower", "torso_base"]),
  torso_base: Object.freeze(["neck_collar", "arm_left", "arm_right", "pelvis_base", "legs_base"]),
  arm_left: Object.freeze(["torso_base"]),
  arm_right: Object.freeze(["torso_base"]),
  pelvis_base: Object.freeze(["torso_base", "leg_left", "leg_right", "tail_back"]),
  leg_left: Object.freeze(["pelvis_base"]),
  leg_right: Object.freeze(["pelvis_base"]),
  legs_base: Object.freeze(["torso_base", "tail_back"]),
  tail_back: Object.freeze(["pelvis_base", "legs_base"]),
});

const PART_IGNITION_HEAT_THRESHOLD = 100;
const PART_HEAT_COOL_PER_SEC = 11.5;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function deterministicUnit(seed) {
  const n = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

// ---------------------------------------------------------------------------
// Built-in MDS-Aligned Per-Part Status Effects
// ---------------------------------------------------------------------------

registerStatusEffect({
  id: "short_circuit",
  name: "Short Circuit",
  onApply(mgr, inst) {
    const r = mgr._nextRandLive();
    // Schedule randomized next pulse right away (never 0, which caused an instant back-to-back double stun!)
    inst.nextPulseTimer = inst.immediateStun ? 6.0 + r * 9.0 : 3.2 + r * 3.8;
    inst.stunTimer = inst.immediateStun ? Math.max(0.42, inst.stunDuration || 0.48) : 0;
    inst.telegraphed = false;
    inst.sparkAcc = 0;
    inst.expireTimer = 32.0 + mgr._nextRandLive() * 14.0;
    if (inst.stunTimer > 0) {
      mgr._emitShortPulse(inst, true);
    }
  },
  tick(mgr, inst, dt) {
    if (mgr.ctrl.faults.coreOffline) {
      inst.stunTimer = 0;
      return false;
    }

    inst.expireTimer -= dt;
    if (inst.expireTimer <= 0 && inst.stunTimer <= 0) {
      return false;
    }

    if (inst.stunTimer > 0) {
      inst.stunTimer = Math.max(0, inst.stunTimer - dt);
      mgr._markShortedPart(inst.partId);
      inst.sparkAcc += dt * 11.0;
      if (inst.sparkAcc >= 1.0) {
        inst.sparkAcc -= 1.0;
        mgr._spawnPartSpark(inst, 1.0);
      }
      return true;
    }

    inst.nextPulseTimer -= dt;
    if (!inst.telegraphed && inst.nextPulseTimer <= 0.30 && inst.nextPulseTimer > 0) {
      inst.telegraphed = true;
      mgr._spawnPartSpark(inst, 0.55);
    }

    if (inst.nextPulseTimer <= 0) {
      const r = mgr._nextRandLive();
      inst.stunTimer = 0.42 + clamp(inst.intensity, 0.3, 1.5) * 0.16;
      // Randomized 6.0s..15.0s spacing (median ~10s, slightly tighter at extreme damage)
      inst.nextPulseTimer = 6.0 + r * 9.0 - clamp(inst.intensity - 0.6, 0, 1) * 1.2;
      inst.telegraphed = false;
      mgr._markShortedPart(inst.partId);
      mgr._emitShortPulse(inst, false);

      // MDS cross-interaction: electrical arc ignites oil leak on this or an adjacent part!
      if (mgr.hasEffect(inst.partId, "oil_leak") || mgr.hasNeighborEffect(inst.partId, "oil_leak")) {
        const oilTarget = mgr.hasEffect(inst.partId, "oil_leak")
          ? mgr.getEffect(inst.partId, "oil_leak")
          : mgr.getNeighborEffect(inst.partId, "oil_leak");
        if (oilTarget) {
          mgr.applyEffect("fire", oilTarget.partId, {
            lx: oilTarget.lx,
            ly: oilTarget.ly,
            intensity: 1.05,
            reason: "short_spark",
          });
        }
      }
    }
    return true;
  },
});

registerStatusEffect({
  id: "oil_leak",
  name: "Oil Leak",
  onApply(mgr, inst) {
    inst.dropAcc = 0;
    inst.isFuelTank = Boolean(inst.isFuelTank);
    // If fire is already burning here or next door, ignite immediately
    if (mgr.hasEffect(inst.partId, "fire") || mgr.hasNeighborEffect(inst.partId, "fire")) {
      mgr.applyEffect("fire", inst.partId, {
        lx: inst.lx,
        ly: inst.ly,
        intensity: 1.0,
        reason: "oil_contact",
      });
    }
  },
  tick(mgr, inst, dt) {
    const tank = mgr.ctrl.components.fuel_tank;
    if (inst.isFuelTank) {
      if (!tank.leaking || tank.fuel <= 0.001) {
        return false;
      }
      // If fire is burning on this part or adjacent, keep oil actively burning
      if (!mgr.hasEffect(inst.partId, "fire") && mgr.hasNeighborEffect(inst.partId, "fire")) {
        mgr.applyEffect("fire", inst.partId, {
          lx: inst.lx,
          ly: inst.ly,
          intensity: 1.05,
          reason: "fire_spread",
        });
      }
      return true;
    }

    // Non-fuel-tank hydraulic limb leaks persist cleanly while breached (light rate handled in breach site)
    return true;
  },
});

registerStatusEffect({
  id: "fire",
  name: "Fire",
  onApply(mgr, inst) {
    inst.elapsed = 0;
    inst.flameAcc = 0.85;
    inst.sootAcc = 0;
    inst.spreadAcc = 0;
    inst.cookoff = 0;
    inst.burnRemaining = inst.burnDuration || (11.5 + mgr._nextRand() * 4.5);
    mgr._stampFireSoot(inst, true);
    mgr._emitFireIgnite(inst);
  },
  tick(mgr, inst, dt) {
    inst.elapsed += dt;
    const isTorso = inst.partId === "torso_base";
    const tank = mgr.ctrl.components.fuel_tank;
    const hasFuelHere = isTorso && tank.leaking && tank.fuel > 0.01;

    // 1. Vivid localized flame + ember + smoke plume anchored to this specific part
    const flameRate = (hasFuelHere ? 14.0 : 9.0) * clamp(inst.intensity, 0.55, 1.5);
    inst.flameAcc += dt * flameRate;
    while (inst.flameAcc >= 1.0) {
      inst.flameAcc -= 1.0;
      mgr._spawnPartFlame(inst, hasFuelHere ? inst.intensity * 1.25 : inst.intensity);
    }

    // 2. Periodic scorch/heat staining & slow localized thermal damage
    inst.sootAcc += dt;
    if (inst.sootAcc >= 0.42) {
      inst.sootAcc -= 0.42;
      mgr._stampFireSoot(inst, false);
      const zoneKey = mgr.ctrl._zoneKeyFor(inst.partId, inst.partId === "torso_base" ? "abs" : "chest");
      if (mgr.ctrl.zones[zoneKey] !== undefined) {
        mgr.ctrl.zones[zoneKey] = clamp(mgr.ctrl.zones[zoneKey] - 0.008 * inst.intensity, 0, 1);
      }
    }

    // 3. Fuel consumption & MDS-style fuel-tank cookoff flare when fire burns on a leaking fuel tank
    if (hasFuelHere) {
      tank.fuel = Math.max(0, tank.fuel - 0.032 * inst.intensity * dt);
      mgr.ctrl.faults.fuelLevel = tank.fuel;
      if (!tank.ruptured && tank.fuel > 0.25) {
        inst.cookoff += 28.0 * inst.intensity * dt;
        if (inst.cookoff >= 100) {
          inst.cookoff = 0;
          const prevFuel = tank.fuel;
          tank.hp = 0;
          tank.broken = true;
          tank.ruptured = true;
          tank.fuel = Math.min(tank.fuel, 0.06);
          mgr.ctrl.faults.fuelLevel = tank.fuel;
          const worldPt = mgr.resolveWorldPoint(inst);
          if (worldPt && mgr.ctrl.engine?.vfx?.spawnOilRupture) {
            mgr.ctrl.engine.vfx.spawnOilRupture(
              worldPt.x,
              worldPt.y,
              {
                layerId: inst.partId,
                lx: inst.lx,
                ly: inst.ly,
              },
              prevFuel
            );
          }
          if (worldPt && mgr.ctrl.engine?.vfx?.spawnFirePlume) {
            for (let k = 0; k < 6; k++) {
              mgr.ctrl.engine.vfx.spawnFirePlume(worldPt.x, worldPt.y, 1.55);
            }
          }
          mgr.ctrl.onSfx("dmg_breach", {});
          if (mgr.ctrl._bubbleCooldown <= 0) {
            mgr.ctrl.onBubble("fuel_rupture");
            mgr.ctrl._bubbleCooldown = 4.5;
          }
          if (typeof mgr.ctrl.onStateChange === "function") {
            mgr.ctrl.onStateChange();
          }
        }
      }
      // Keep flame alive while fuel feeds it
      inst.burnRemaining = Math.max(inst.burnRemaining, 4.5);
    } else {
      inst.burnRemaining -= dt;
      if (inst.burnRemaining < 2.2) {
        inst.intensity = Math.max(0.28, inst.burnRemaining / 2.2);
      }
      if (inst.burnRemaining <= 0) {
        mgr.partHeat.set(inst.partId, 20);
        return false;
      }
    }

    // 4. Gradual MDS-style heat conduction to connected adjacent parts after initial burn-in delay
    if (inst.elapsed >= 1.6) {
      inst.spreadAcc += dt;
      if (inst.spreadAcc >= 0.35) {
        inst.spreadAcc -= 0.35;
        const neighbors = PART_ADJACENCY[inst.partId] || [];
        const baseHeatStep = 14.5 * 0.35 * clamp(inst.intensity, 0.7, 1.35);
        for (let i = 0; i < neighbors.length; i++) {
          const nid = neighbors[i];
          if (mgr.hasEffect(nid, "fire")) continue;
          if (mgr.ctrl.debris?.isSevered(nid)) continue;
          // Conduct faster into oil-soaked neighbors, gentler into dry intact armor
          const hasOil = mgr.hasEffect(nid, "oil_leak");
          const mult = hasOil ? 3.2 : 0.72 + mgr._nextRand() * 0.48;
          mgr.addPartHeat(nid, baseHeatStep * mult, null);
        }
      }
    }

    mgr._markBurningPart(inst.partId);
    return true;
  },
});

// ---------------------------------------------------------------------------
// Per-Part Status Effect Manager
// ---------------------------------------------------------------------------

export class PartStatusManager {
  constructor(ctrl) {
    this.ctrl = ctrl;
    this.effects = new Map();     // `${partId}:${effectId}` -> instance
    this.partHeat = new Map();    // partId -> 0..100
    this._randSeq = 1;
    this._fireBubbleSent = false;
    this._shortBubbleSent = false;

    // Zero-alloc per-frame summary flags read by rig.js & destruction.js
    this.flags = {
      armLShorted: false,
      armRShorted: false,
      headShorted: false,
      jawShorted: false,
      torsoShorted: false,
      legsShorted: false,
      tailShorted: false,
      anyShorted: false,
      burningArmL: false,
      burningArmR: false,
      burningTorso: false,
      burningHead: false,
      anyFire: false,
      fireCount: 0,
      shortedCount: 0,
    };
  }

  _nextRand() {
    this._randSeq += 1;
    return deterministicUnit(this._randSeq);
  }

  _nextRandLive() {
    return Math.random();
  }

  clear() {
    this.effects.clear();
    this.partHeat.clear();
    this._fireBubbleSent = false;
    this._shortBubbleSent = false;
    this._resetFlags();
  }

  _resetFlags() {
    const f = this.flags;
    f.armLShorted = false;
    f.armRShorted = false;
    f.headShorted = false;
    f.jawShorted = false;
    f.torsoShorted = false;
    f.legsShorted = false;
    f.tailShorted = false;
    f.anyShorted = false;
    f.burningArmL = false;
    f.burningArmR = false;
    f.burningTorso = false;
    f.burningHead = false;
    f.anyFire = false;
    f.fireCount = 0;
    f.shortedCount = 0;
  }

  _key(partId, effectId) {
    return `${partId}:${effectId}`;
  }

  hasEffect(partId, effectId) {
    return this.effects.has(this._key(partId, effectId));
  }

  getEffect(partId, effectId) {
    return this.effects.get(this._key(partId, effectId)) || null;
  }

  hasNeighborEffect(partId, effectId) {
    const neighbors = PART_ADJACENCY[partId];
    if (!neighbors) return false;
    for (let i = 0; i < neighbors.length; i++) {
      if (this.hasEffect(neighbors[i], effectId)) return true;
    }
    return false;
  }

  getNeighborEffect(partId, effectId) {
    const neighbors = PART_ADJACENCY[partId];
    if (!neighbors) return null;
    for (let i = 0; i < neighbors.length; i++) {
      const e = this.getEffect(neighbors[i], effectId);
      if (e) return e;
    }
    return null;
  }

  /**
   * Remove all active status effects & residual heat belonging to a severed part.
   */
  removePartEffects(partId) {
    if (!partId) return;
    for (const [key, inst] of this.effects) {
      if (inst.partId === partId) {
        this.effects.delete(key);
      }
    }
    this.partHeat.delete(partId);
  }

  /**
   * Autonomous self-aid (`pat_fire`) suppression: pats down active flames on `partId`,
   * rapidly reducing burn duration and cooling heat until extinguished.
   */
  suppressFire(partId, drainSec = 3.2) {
    const inst = this.getEffect(partId, "fire");
    if (!inst) return false;
    const isFuelFed =
      partId === "torso_base" &&
      this.ctrl.components.fuel_tank.leaking &&
      this.ctrl.components.fuel_tank.fuel > 0.01;
    const effDrain = isFuelFed ? drainSec * 0.45 : drainSec;
    inst.burnRemaining = Math.max(0, (inst.burnRemaining || 0) - effDrain);
    inst.intensity = clamp(inst.intensity - (isFuelFed ? 0.14 : 0.24), 0.22, 1.5);
    const curHeat = this.partHeat.get(partId) || 0;
    this.partHeat.set(partId, Math.max(0, curHeat - 28));
    if (!isFuelFed && inst.burnRemaining <= 0.05) {
      this.effects.delete(this._key(partId, "fire"));
      this.partHeat.set(partId, 12);
      return true; // Extinguished!
    }
    return false;
  }

  _defaultPartLocalAnchor(partId) {
    const layer = this.ctrl.engine?.layerMap?.get(partId);
    const bb = layer?.def?.bbox;
    if (bb) {
      return { x: (bb[0] + bb[2]) * 0.5, y: (bb[1] + bb[3]) * 0.5 };
    }
    return {
      x: (this.ctrl.engine?.canvasWidth || 1752) * 0.5,
      y: (this.ctrl.engine?.canvasHeight || 2336) * 0.35,
    };
  }

  _attachArmSleeveCoords(inst) {
    const armKey = inst.partId === "arm_left" ? "left" : inst.partId === "arm_right" ? "right" : null;
    if (!armKey) return;
    const pose = this.ctrl._armPoses?.[armKey] || "normal";
    const bone = this.ctrl._armBones?.[armKey]?.[pose] || this.ctrl._armBones?.[armKey]?.normal;
    if (!bone || typeof this.ctrl._projectArmPoint !== "function") return;
    const uv = this.ctrl._projectArmPoint(bone, inst.lx, inst.ly);
    if (uv) {
      inst.sleeveT = uv.t;
      inst.sleeveS = uv.s;
    }
  }

  syncArmPose(layerId, bone, unprojectFn) {
    if (!bone || typeof unprojectFn !== "function") return;
    for (const inst of this.effects.values()) {
      if (inst.partId === layerId && inst.sleeveT !== undefined && inst.sleeveS !== undefined) {
        const pt = unprojectFn(bone, inst.sleeveT, inst.sleeveS);
        if (pt) {
          inst.lx = pt.x;
          inst.ly = pt.y;
        }
      }
    }
  }

  resolveWorldPoint(inst) {
    const eng = this.ctrl.engine;
    if (!eng || typeof eng.transformLayerPoint !== "function") {
      return { x: inst.lx, y: inst.ly };
    }
    return eng.transformLayerPoint(inst.partId, inst.lx, inst.ly);
  }

  applyEffect(effectId, partId, opts = {}) {
    const def = getStatusEffect(effectId);
    if (!def || !partId) return null;
    const key = this._key(partId, effectId);
    const existing = this.effects.get(key);
    const fallback = this._defaultPartLocalAnchor(partId);
    const lx = typeof opts.lx === "number" ? opts.lx : fallback.x;
    const ly = typeof opts.ly === "number" ? opts.ly : fallback.y;

    if (existing) {
      existing.intensity = clamp(Math.max(existing.intensity, opts.intensity ?? 1.0), 0.25, 1.8);
      if (typeof opts.lx === "number" && typeof opts.ly === "number") {
        existing.lx = lx;
        existing.ly = ly;
        this._attachArmSleeveCoords(existing);
      }
      if (effectId === "short_circuit") {
        existing.expireTimer = Math.max(existing.expireTimer || 24, 32.0);
        if (opts.immediateStun && existing.stunTimer <= 0) {
          existing.stunTimer = Math.max(0.42, opts.stunDuration || 0.48);
          existing.nextPulseTimer = 6.0 + this._nextRandLive() * 9.0;
          this._emitShortPulse(existing, true);
        }
      } else if (effectId === "fire") {
        existing.burnRemaining = Math.max(existing.burnRemaining || 0, opts.burnDuration || 12.0);
      }
      return existing;
    }

    const inst = {
      effectId,
      partId,
      lx,
      ly,
      intensity: clamp(opts.intensity ?? 1.0, 0.25, 1.8),
      immediateStun: Boolean(opts.immediateStun),
      stunDuration: opts.stunDuration || 0.48,
      isFuelTank: Boolean(opts.isFuelTank),
      burnDuration: opts.burnDuration || 0,
      reason: opts.reason || "direct",
      stunTimer: 0,
      nextPulseTimer: 0,
      elapsed: 0,
      newlyApplied: true,
    };
    this._attachArmSleeveCoords(inst);
    this.effects.set(key, inst);
    if (def.onApply) def.onApply(this, inst);
    return inst;
  }

  addPartHeat(partId, deltaHeat, anchor = null) {
    if (!partId || deltaHeat <= 0) return false;
    const prev = this.partHeat.get(partId) || 0;
    const next = clamp(prev + deltaHeat, 0, PART_IGNITION_HEAT_THRESHOLD + 20);
    this.partHeat.set(partId, next);
    if (next >= PART_IGNITION_HEAT_THRESHOLD && !this.hasEffect(partId, "fire")) {
      this.applyEffect("fire", partId, {
        lx: anchor?.lx,
        ly: anchor?.ly,
        intensity: 1.0,
        reason: "overheat",
      });
      return true;
    }
    return false;
  }

  _markShortedPart(partId) {
    const f = this.flags;
    f.anyShorted = true;
    f.shortedCount += 1;
    if (partId === "arm_left") f.armLShorted = true;
    else if (partId === "arm_right") f.armRShorted = true;
    else if (partId === "head_base" || partId === "brow_l" || partId === "brow_r" || partId === "dorsal_fin") {
      f.headShorted = true;
    } else if (partId === "jaw_lower") f.jawShorted = true;
    else if (partId === "torso_base" || partId === "neck_collar") f.torsoShorted = true;
    else if (partId === "legs_base" || partId === "pelvis_base" || partId === "leg_left" || partId === "leg_right") {
      f.legsShorted = true;
    } else if (partId === "tail_back") f.tailShorted = true;
  }

  _markBurningPart(partId) {
    const f = this.flags;
    f.anyFire = true;
    f.fireCount += 1;
    if (partId === "arm_left") f.burningArmL = true;
    else if (partId === "arm_right") f.burningArmR = true;
    else if (partId === "torso_base") f.burningTorso = true;
    else if (partId === "head_base" || partId === "brow_l" || partId === "brow_r" || partId === "jaw_lower") {
      f.burningHead = true;
    }
  }

  _spawnPartSpark(inst, intensity = 1.0) {
    const pt = this.resolveWorldPoint(inst);
    const vfx = this.ctrl.engine?.vfx;
    if (!vfx) return;
    if (typeof vfx.spawnPartShortCircuit === "function") {
      vfx.spawnPartShortCircuit(pt.x, pt.y, intensity);
    } else if (typeof vfx.spawnBreachLeak === "function") {
      vfx.spawnBreachLeak(pt.x, pt.y, "spark", intensity);
    }
  }

  _spawnPartFlame(inst, intensity = 1.0) {
    const pt = this.resolveWorldPoint(inst);
    const vfx = this.ctrl.engine?.vfx;
    if (!vfx) return;
    if (typeof vfx.spawnFirePlume === "function") {
      vfx.spawnFirePlume(pt.x, pt.y, intensity);
    } else if (typeof vfx.spawnBreachLeak === "function") {
      vfx.spawnBreachLeak(pt.x, pt.y, "smoke", intensity);
    }
  }

  _emitShortPulse(inst, fromHit) {
    this._spawnPartSpark(inst, 1.15);
    if (inst.partId === "head_base" || inst.partId === "brow_l" || inst.partId === "brow_r") {
      this.ctrl.faults.opticGlitchTimer = Math.max(this.ctrl.faults.opticGlitchTimer, 0.70);
    }
    if (!fromHit && this.ctrl._canPlayToolSfx("dmg_fault", 0.35)) {
      this.ctrl.onSfx("dmg_fault", {});
    }
    if (!this._shortBubbleSent && this.ctrl._bubbleCooldown <= 0) {
      this._shortBubbleSent = true;
      this.ctrl.onBubble("short_circuit");
      this.ctrl._bubbleCooldown = 4.2;
    }
  }

  _emitFireIgnite(inst) {
    this._spawnPartFlame(inst, 1.35);
    if (this.ctrl._canPlayToolSfx("dmg_fire", 0.35)) {
      this.ctrl.onSfx("dmg_fire", {});
    }
    if (!this._fireBubbleSent && this.ctrl._bubbleCooldown <= 0) {
      this._fireBubbleSent = true;
      this.ctrl.onBubble("part_fire");
      this.ctrl._bubbleCooldown = 4.2;
    }
  }

  _stampFireSoot(inst, initial) {
    const surf = this.ctrl._ensureSurface?.(inst.partId);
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
      seed: ++this.ctrl._stampSeq,
    };
    this.ctrl._stampSurface(surf, inst.lx, inst.ly, spec);
  }

  update(dt) {
    this._resetFlags();

    // Cool non-burning part heat gradually
    for (const [partId, heat] of this.partHeat) {
      if (this.hasEffect(partId, "fire")) continue;
      const next = heat - PART_HEAT_COOL_PER_SEC * dt;
      if (next <= 0.1) this.partHeat.delete(partId);
      else this.partHeat.set(partId, next);
    }

    // Tick every active per-part status effect independently
    for (const [key, inst] of this.effects) {
      const def = getStatusEffect(inst.effectId);
      if (!def) {
        this.effects.delete(key);
        continue;
      }
      const keep = def.tick(this, inst, dt);
      if (!keep) {
        this.effects.delete(key);
      }
    }

    return this.flags;
  }

  getSnapshot() {
    const byPart = {};
    for (const inst of this.effects.values()) {
      if (!byPart[inst.partId]) byPart[inst.partId] = [];
      byPart[inst.partId].push(inst.effectId);
    }
    return byPart;
  }
}
