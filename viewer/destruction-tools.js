/**
 * destruction-tools.js — Extensible zero-dependency Damage-Type & Weapon Tool Registry
 * for Agent Companion Destruction Mode (MDS-inspired data-driven architecture).
 *
 * Adding a new weapon/tool in future phases requires only calling `registerDestructionTool()`
 * (and optionally `registerDamageType()`) without modifying core hit-resolution branching.
 */

const _damageTypes = new Map();
const _tools = new Map();

export function registerDamageType(def) {
  if (!def || typeof def.id !== "string" || !def.id) {
    throw new Error("DamageType definition requires a non-empty string id");
  }
  const frozen = Object.freeze({
    allowDirectIntactBreach: false,
    breachCrackThreshold: 0.28,
    breachZoneThreshold: 0.72,
    dentedShockTransfer: 0.18,
    bypassExteriorExposure: false,
    shortCircuitWeight: 0.15,
    opticDirectMultiplier: 1.0,
    opticSplashRadiusPx: 26,
    severMultiplier: 0.0,
    dentStrength: 0.0,
    ...def,
  });
  _damageTypes.set(frozen.id, frozen);
  return frozen;
}

export function getDamageType(id) {
  return _damageTypes.get(id) || _damageTypes.get("blunt");
}

export function listDamageTypes() {
  return Array.from(_damageTypes.values());
}

export function registerDestructionTool(def) {
  if (!def || typeof def.id !== "string" || !def.id) {
    throw new Error("Destruction tool definition requires a non-empty string id");
  }
  const dmgTypeDef = _damageTypes.get(def.damageType || "blunt") || _damageTypes.get("blunt");
  const defaultArmorNormal = dmgTypeDef?.allowDirectIntactBreach ? 1.05 : 0.34;
  const defaultArmorGuarded = dmgTypeDef?.allowDirectIntactBreach ? 0.55 : 0.18;
  const frozen = Object.freeze({
    mode: "impact",          // "impact" | "drag" | "hybrid"
    damageType: "blunt",
    minStepPx: 0,
    interpStepPx: 0,
    maxInterpSteps: 1,
    sfxKey: "dmg_hammer",
    sfxCooldownSec: 0,
    vfxStyle: def.id,
    triggersGuard: true,
    isOrdnance: false,
    heatAdd: 0,
    ignitesOil: false,
    shortCircuitPower: dmgTypeDef?.shortCircuitWeight ?? 0.15,
    severPower: dmgTypeDef?.severMultiplier ?? 0.75,
    armorRadiusPx: 64,
    armorDamage: Object.freeze({ normal: defaultArmorNormal, guarded: defaultArmorGuarded }),
    hitstopSec: Object.freeze({ normal: 0.024, breach: 0.044, guarded: 0.030 }),
    zoneDamage: Object.freeze({ normal: 0.10, guarded: 0.045, internal: 0.15 }),
    internalDamage: Object.freeze({ exposed: 0.10, shielded: 0.02, opticDirect: 0.40 }),
    stamp: Object.freeze({}),
    ...def,
  });
  _tools.set(frozen.id, frozen);
  return frozen;
}

export function getDestructionTool(id) {
  return _tools.get(id) || null;
}

export function listDestructionTools() {
  return Array.from(_tools.values());
}

export function getDestructionToolIds() {
  return Array.from(_tools.keys());
}

// ---------------------------------------------------------------------------
// Built-in MDS-aligned Damage Types
// ---------------------------------------------------------------------------

registerDamageType({
  id: "blunt",
  allowDirectIntactBreach: false, // Dents/cracks exterior locally first; shatters once fatigued
  breachCrackThreshold: 0.26,
  breachZoneThreshold: 0.74,
  dentedShockTransfer: 0.24,      // Heavy impact shock partially transmits behind intact armor
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.12,
  opticDirectMultiplier: 1.15,
  opticSplashRadiusPx: 28,
  severMultiplier: 0.72,
  dentStrength: 1.0,
});

registerDamageType({
  id: "shear",
  allowDirectIntactBreach: false, // Continuous laser burns & slices through local armor in sustained contact
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.06,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.16,
  opticDirectMultiplier: 1.15,
  opticSplashRadiusPx: 18,
  severMultiplier: 1.60,          // Excels at slicing through peripheral limbs & joints
  dentStrength: 0.15,
});

registerDamageType({
  id: "pierce",
  allowDirectIntactBreach: false, // High-caliber AP railgun deeply fractures intact plate and punches through on follow-up
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.34,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.24,
  opticDirectMultiplier: 1.85,    // Direct sniper shot destroys an eye cleanly
  opticSplashRadiusPx: 26,
  severMultiplier: 1.25,
  dentStrength: 0.50,
});

registerDamageType({
  id: "shock",
  allowDirectIntactBreach: false, // High-voltage arcs barely dent steel but disrupt electronics & optics
  breachCrackThreshold: 0.72,
  breachZoneThreshold: 0.30,
  dentedShockTransfer: 0.48,      // Electrical surge leaks through seams/optics even before breach
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.96,       // Primary short-circuit weapon
  opticDirectMultiplier: 1.50,
  opticSplashRadiusPx: 34,
  severMultiplier: 0.0,
  dentStrength: 0.0,
});

registerDamageType({
  id: "thermal",
  allowDirectIntactBreach: false, // Sweeping flamethrower scorches armor & rapidly ignites parts/fuel
  breachCrackThreshold: 0.95,
  breachZoneThreshold: 0.12,
  dentedShockTransfer: 0.10,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.03,
  opticDirectMultiplier: 0.45,
  opticSplashRadiusPx: 24,
  severMultiplier: 0.0,
  dentStrength: 0.0,
});

registerDamageType({
  id: "explosive",
  allowDirectIntactBreach: true,  // Concussive sticky bomb detonation shatters intact armor wide open & severs damaged limbs
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.60,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.42,
  opticDirectMultiplier: 1.65,
  opticSplashRadiusPx: 56,
  severMultiplier: 2.35,
  dentStrength: 0.95,
});

// ---------------------------------------------------------------------------
// Built-in 6 Core Tools (Hammer, Laser, Railgun, Shock, Flamethrower, Sticky Bomb)
// Distinct armor-fatigue, hull/internal damage, severance, thermal heat, and EMP profiles.
// ---------------------------------------------------------------------------

registerDestructionTool({
  id: "hammer",
  mode: "impact",
  damageType: "blunt",
  sfxKey: "dmg_hammer",
  sfxCooldownSec: 0,
  vfxStyle: "hammer",
  triggersGuard: true,
  heatAdd: 0,
  ignitesOil: false,
  shortCircuitPower: 0.12,
  severPower: 0.72,
  armorRadiusPx: 74,
  armorDamage: Object.freeze({ normal: 0.32, guarded: 0.17 }), // ~3-4 solid local hits to shatter unguarded plate (~6 guarded)
  hitstopSec: Object.freeze({ normal: 0.030, breach: 0.052, guarded: 0.036 }),
  zoneDamage: Object.freeze({ normal: 0.08, guarded: 0.032, internal: 0.13 }),
  internalDamage: Object.freeze({ exposed: 0.10, shielded: 0.012, opticDirect: 0.34 }),
  buildStamp({ shouldBreach, isInternalHit, guarded, localWear = 0 }) {
    const w = Math.max(0.25, Math.min(1.0, localWear));
    return {
      breachRadiusPx: shouldBreach ? (guarded ? 44 : 60) : 0,
      breachStrength: shouldBreach ? 1.0 : 0,
      internalRadiusPx: isInternalHit ? (guarded ? 44 : 58) : 0,
      internalDamageDelta: isInternalHit ? (guarded ? 0.28 : 0.42) : 0,
      crackRadiusPx: (guarded ? 78 : 110) * (0.68 + 0.45 * w),
      crackRays: shouldBreach ? (guarded ? 6 : 8) : Math.max(4, Math.round(4 + w * 4)),
      crackStrength: shouldBreach ? 0.96 : 0.52 + 0.42 * w,
      scorchRadiusPx: guarded ? 66 : isInternalHit ? 102 : 82,
      scorchStrength: isInternalHit ? 0.52 : 0.28 + 0.20 * w,
      heatRadiusPx: shouldBreach ? 60 : isInternalHit ? 46 : 0,
      heatStrength: shouldBreach ? 0.36 : isInternalHit ? 0.44 : 0,
      heatRing: true,
      jaggedness: 0.48,
    };
  },
});

registerDestructionTool({
  id: "laser",
  mode: "drag",
  damageType: "shear",
  minStepPx: 14,
  interpStepPx: 16,
  maxInterpSteps: 10,
  sfxKey: "dmg_laser",
  sfxCooldownSec: 0.11,
  vfxStyle: "laser",
  triggersGuard: true,
  heatAdd: 11,      // Focused thermal beam: needs sustained contact (~9 steps) to ignite dry metal, ignites oil quickly
  ignitesOil: true,
  shortCircuitPower: 0.16,
  severPower: 1.60,
  armorRadiusPx: 34,
  armorDamage: Object.freeze({ normal: 0.36, guarded: 0.20 }), // Quick flick scores/heats paint; sustained cut slices open
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.028, guarded: 0.012, internal: 0.044 }),
  internalDamage: Object.freeze({ exposed: 0.036, shielded: 0.004, opticDirect: 0.16 }),
  buildStamp({ shouldBreach, isInternalHit, isDragStep }) {
    if (isDragStep) {
      return {
        breachRadiusPx: shouldBreach ? 20 : 0,
        breachStrength: shouldBreach ? 1.0 : 0,
        internalRadiusPx: isInternalHit ? 22 : 0,
        internalDamageDelta: isInternalHit ? 0.22 : 0,
        crackRadiusPx: 28,
        crackRays: 2,
        crackStrength: shouldBreach ? 0.52 : 0.44,
        scorchRadiusPx: 44,
        scorchStrength: 0.82,
        heatRadiusPx: 32,
        heatStrength: 0.96,
        heatRing: false,
        jaggedness: 0.28,
      };
    }
    return {
      breachRadiusPx: shouldBreach ? 24 : 0,
      breachStrength: shouldBreach ? 1.0 : 0,
      internalRadiusPx: isInternalHit ? 28 : 0,
      internalDamageDelta: isInternalHit ? 0.30 : 0,
      crackRadiusPx: 38,
      crackRays: 3,
      crackStrength: 0.55,
      scorchRadiusPx: 50,
      scorchStrength: 0.84,
      heatRadiusPx: 36,
      heatStrength: 0.98,
      heatRing: false,
      jaggedness: 0.30,
    };
  },
});

registerDestructionTool({
  id: "railgun",
  mode: "impact",
  damageType: "pierce",
  sfxKey: "dmg_railgun",
  sfxCooldownSec: 0,
  vfxStyle: "railgun",
  triggersGuard: true,
  heatAdd: 5,       // Kinetic AP penetrator: brief friction heat only; rarely ignites dry armor
  ignitesOil: true,
  shortCircuitPower: 0.24,
  severPower: 1.25,
  armorRadiusPx: 66,
  armorDamage: Object.freeze({ normal: 0.58, guarded: 0.32 }), // Heavy AP: 2 direct shots punch through intact steel (3-4 guarded)
  hitstopSec: Object.freeze({ normal: 0.044, breach: 0.050, guarded: 0.040 }),
  zoneDamage: Object.freeze({ normal: 0.16, guarded: 0.075, internal: 0.24 }),
  internalDamage: Object.freeze({ exposed: 0.20, shielded: 0.035, opticDirect: 0.72 }),
  buildStamp({ shouldBreach, isInternalHit, guarded, localWear = 0 }) {
    const w = Math.max(0.45, Math.min(1.0, localWear));
    return {
      breachRadiusPx: shouldBreach ? (guarded ? 36 : 46) : 0,
      breachStrength: shouldBreach ? 1.0 : 0,
      internalRadiusPx: isInternalHit ? (guarded ? 42 : 52) : 0,
      internalDamageDelta: isInternalHit ? 0.52 : 0,
      crackRadiusPx: (guarded ? 115 : 148) * (0.75 + 0.28 * w),
      crackRays: shouldBreach ? 9 : 7,
      crackStrength: shouldBreach ? 1.0 : 0.84,
      scorchRadiusPx: isInternalHit ? 104 : 88,
      scorchStrength: isInternalHit ? 0.88 : 0.72,
      heatRadiusPx: 58,
      heatStrength: shouldBreach ? 0.95 : 0.72,
      heatRing: true,
      jaggedness: 0.36,
    };
  },
});

registerDestructionTool({
  id: "shock",
  mode: "hybrid",
  damageType: "shock",
  minStepPx: 38,
  interpStepPx: 0,
  maxInterpSteps: 1,
  sfxKey: "dmg_shock",
  sfxCooldownSec: 0.22,
  vfxStyle: "shock",
  triggersGuard: true,
  heatAdd: 3.5,     // Realistic electrical arc heat (~1/12 of flamethrower): won't set dry steel ablaze, sparks still ignite leaked oil
  ignitesOil: true,
  shortCircuitPower: 0.96,
  severPower: 0.0,
  armorRadiusPx: 54,
  armorDamage: Object.freeze({ normal: 0.12, guarded: 0.06 }), // Minimal structural armor breakage
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.035, guarded: 0.016, internal: 0.095 }),
  internalDamage: Object.freeze({ exposed: 0.085, shielded: 0.038, opticDirect: 0.38 }),
  buildStamp({ shouldBreach, isInternalHit }) {
    return {
      breachRadiusPx: shouldBreach || isInternalHit ? 22 : 0,
      breachStrength: shouldBreach || isInternalHit ? 0.90 : 0,
      internalRadiusPx: isInternalHit ? 50 : 0,
      internalDamageDelta: isInternalHit ? 0.34 : 0,
      crackRadiusPx: 76,
      crackRays: 4,
      crackStrength: 0.44,
      scorchRadiusPx: 98,
      scorchStrength: isInternalHit ? 0.84 : 0.66,
      heatRadiusPx: 40,
      heatStrength: 0.28,
      heatRing: false,
      jaggedness: 0.44,
    };
  },
});

registerDestructionTool({
  id: "flamethrower",
  mode: "drag",
  damageType: "thermal",
  minStepPx: 14,
  interpStepPx: 22,
  maxInterpSteps: 6,
  sfxKey: "dmg_flame",
  sfxCooldownSec: 0.14,
  vfxStyle: "flamethrower",
  triggersGuard: true,
  heatAdd: 42,      // Dedicated incendiary weapon: ignites dry metal quickly (~2.5 steps) and cooks off fuel
  ignitesOil: true,
  shortCircuitPower: 0.03,
  severPower: 0.0,
  armorRadiusPx: 64,
  armorDamage: Object.freeze({ normal: 0.04, guarded: 0.02 }),
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.012, guarded: 0.006, internal: 0.022 }),
  internalDamage: Object.freeze({ exposed: 0.018, shielded: 0.002, opticDirect: 0.07 }),
  buildStamp({ isInternalHit }) {
    return {
      breachRadiusPx: 0,
      breachStrength: 0,
      internalRadiusPx: isInternalHit ? 38 : 0,
      internalDamageDelta: isInternalHit ? 0.22 : 0,
      crackRadiusPx: 22,
      crackRays: 2,
      crackStrength: 0.22,
      scorchRadiusPx: 88,
      scorchStrength: 0.68,
      heatRadiusPx: 58,
      heatStrength: 0.92,
      heatRing: false,
      jaggedness: 0.32,
    };
  },
});

registerDestructionTool({
  id: "sticky_bomb",
  mode: "impact",
  damageType: "explosive",
  isOrdnance: true,
  sfxKey: "dmg_explosion",
  sfxCooldownSec: 0,
  vfxStyle: "sticky_bomb",
  triggersGuard: true,
  heatAdd: 54,      // Heavy blast flash heat; 2 blasts or oily surface ignites
  ignitesOil: true,
  shortCircuitPower: 0.42,
  severPower: 2.35,
  armorRadiusPx: 185,
  armorDamage: Object.freeze({ normal: 1.45, guarded: 0.85 }), // Concussive charge blows intact armor wide open
  hitstopSec: Object.freeze({ normal: 0.048, breach: 0.056, guarded: 0.042 }),
  zoneDamage: Object.freeze({ normal: 0.34, guarded: 0.18, internal: 0.46 }),
  internalDamage: Object.freeze({ exposed: 0.38, shielded: 0.14, opticDirect: 0.88 }),
  buildStamp({ isInternalHit, guarded }) {
    return {
      breachRadiusPx: guarded ? 105 : 142,
      breachStrength: 1.0,
      internalRadiusPx: isInternalHit ? (guarded ? 108 : 142) : 92,
      internalDamageDelta: isInternalHit ? 0.60 : 0.34,
      crackRadiusPx: guarded ? 225 : 295,
      crackRays: 12,
      crackStrength: 1.0,
      scorchRadiusPx: guarded ? 215 : 275,
      scorchStrength: 0.92,
      heatRadiusPx: 155,
      heatStrength: 1.0,
      heatRing: true,
      jaggedness: 0.54,
    };
  },
});

export const DESTRUCTION_TOOLS = Object.freeze(getDestructionToolIds());
