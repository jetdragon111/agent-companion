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
    hitstopSec: Object.freeze({ normal: 0.024, breach: 0.044, guarded: 0.030 }),
    zoneDamage: Object.freeze({ normal: 0.14, guarded: 0.18, internal: 0.22 }),
    internalDamage: Object.freeze({ exposed: 0.30, shielded: 0.06, opticDirect: 0.55 }),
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
  allowDirectIntactBreach: false, // Dents/cracks exterior first; shatters once weakened
  breachCrackThreshold: 0.26,
  breachZoneThreshold: 0.74,
  dentedShockTransfer: 0.26,      // Heavy impact shock partially transmits behind intact armor
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.18,
  opticDirectMultiplier: 1.25,
  opticSplashRadiusPx: 30,
  severMultiplier: 0.75,
  dentStrength: 1.0,
});

registerDamageType({
  id: "shear",
  allowDirectIntactBreach: true,  // Continuous laser / cutting beam slices exterior cleanly
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.08,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.24,
  opticDirectMultiplier: 1.15,
  opticSplashRadiusPx: 20,
  severMultiplier: 1.55,          // Excels at slicing through peripheral limbs & joints
  dentStrength: 0.15,
});

registerDamageType({
  id: "pierce",
  allowDirectIntactBreach: true,  // High-velocity railgun punches directly through exterior
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.30,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.28,
  opticDirectMultiplier: 1.85,    // Direct sniper shot destroys an eye cleanly
  opticSplashRadiusPx: 28,
  severMultiplier: 1.15,
  dentStrength: 0.45,
});

registerDamageType({
  id: "shock",
  allowDirectIntactBreach: false, // High-voltage arcs scorch armor and fry exposed/sensitive electronics
  breachCrackThreshold: 0.72,
  breachZoneThreshold: 0.30,
  dentedShockTransfer: 0.42,      // Electrical surge leaks through cracks/optics even before breach
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.92,       // Reliably triggers MDS-style short-circuit stuns
  opticDirectMultiplier: 1.45,
  opticSplashRadiusPx: 34,
  severMultiplier: 0.0,
  dentStrength: 0.0,
});

registerDamageType({
  id: "thermal",
  allowDirectIntactBreach: false, // Sweeping flamethrower scorches armor & rapidly ignites parts/fuel
  breachCrackThreshold: 0.95,
  breachZoneThreshold: 0.12,
  dentedShockTransfer: 0.12,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.05,
  opticDirectMultiplier: 0.55,
  opticSplashRadiusPx: 26,
  severMultiplier: 0.0,
  dentStrength: 0.0,
});

registerDamageType({
  id: "explosive",
  allowDirectIntactBreach: true,  // Concussive sticky bomb detonation shatters armor, ignites & severs damaged limbs
  breachCrackThreshold: 0.0,
  breachZoneThreshold: 1.0,
  dentedShockTransfer: 0.55,
  bypassExteriorExposure: false,
  shortCircuitWeight: 0.45,
  opticDirectMultiplier: 1.55,
  opticSplashRadiusPx: 54,
  severMultiplier: 2.25,
  dentStrength: 0.95,
});

// ---------------------------------------------------------------------------
// Built-in 4 Core Tools (Hammer, Laser, Railgun, Shock) — Extensible via Registry
// ---------------------------------------------------------------------------

registerDestructionTool({
  id: "hammer",
  mode: "impact",
  damageType: "blunt",
  sfxKey: "dmg_hammer",
  sfxCooldownSec: 0,
  vfxStyle: "hammer",
  triggersGuard: true,
  hitstopSec: Object.freeze({ normal: 0.030, breach: 0.052, guarded: 0.036 }),
  zoneDamage: Object.freeze({ normal: 0.09, guarded: 0.038, internal: 0.14 }),
  internalDamage: Object.freeze({ exposed: 0.085, shielded: 0.015, opticDirect: 0.36 }),
  buildStamp({ shouldBreach, isInternalHit, guarded }) {
    return {
      breachRadiusPx: shouldBreach ? (guarded ? 46 : 62) : 0,
      breachStrength: shouldBreach ? 1.0 : 0,
      internalRadiusPx: isInternalHit ? (guarded ? 44 : 58) : 0,
      internalDamageDelta: isInternalHit ? (guarded ? 0.28 : 0.42) : 0,
      crackRadiusPx: guarded ? 98 : 136,
      crackRays: guarded ? 6 : 8,
      crackStrength: 0.96,
      scorchRadiusPx: guarded ? 74 : isInternalHit ? 114 : 96,
      scorchStrength: isInternalHit ? 0.78 : 0.42,
      heatRadiusPx: shouldBreach ? 66 : 0,
      heatStrength: shouldBreach ? 0.42 : 0,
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
  heatAdd: 24,
  ignitesOil: true,
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.032, guarded: 0.014, internal: 0.046 }),
  internalDamage: Object.freeze({ exposed: 0.032, shielded: 0.005, opticDirect: 0.16 }),
  buildStamp({ isInternalHit, isDragStep }) {
    if (isDragStep) {
      return {
        breachRadiusPx: 20,
        breachStrength: 1.0,
        internalRadiusPx: isInternalHit ? 22 : 0,
        internalDamageDelta: isInternalHit ? 0.22 : 0,
        crackRadiusPx: 28,
        crackRays: 2,
        crackStrength: 0.46,
        scorchRadiusPx: 44,
        scorchStrength: 0.84,
        heatRadiusPx: 32,
        heatStrength: 1.0,
        heatRing: false,
        jaggedness: 0.28,
      };
    }
    return {
      breachRadiusPx: 25,
      breachStrength: 1.0,
      internalRadiusPx: isInternalHit ? 28 : 0,
      internalDamageDelta: isInternalHit ? 0.30 : 0,
      crackRadiusPx: 40,
      crackRays: 3,
      crackStrength: 0.52,
      scorchRadiusPx: 52,
      scorchStrength: 0.85,
      heatRadiusPx: 36,
      heatStrength: 1.0,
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
  heatAdd: 18,
  ignitesOil: true,
  hitstopSec: Object.freeze({ normal: 0.044, breach: 0.050, guarded: 0.040 }),
  zoneDamage: Object.freeze({ normal: 0.15, guarded: 0.075, internal: 0.19 }),
  internalDamage: Object.freeze({ exposed: 0.125, shielded: 0.03, opticDirect: 0.56 }),
  buildStamp({ isInternalHit, guarded }) {
    return {
      breachRadiusPx: guarded ? 38 : 48,
      breachStrength: 1.0,
      internalRadiusPx: isInternalHit ? (guarded ? 42 : 52) : 0,
      internalDamageDelta: isInternalHit ? 0.50 : 0,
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
  heatAdd: 14,
  ignitesOil: true,
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.055, guarded: 0.028, internal: 0.13 }),
  internalDamage: Object.freeze({ exposed: 0.095, shielded: 0.035, opticDirect: 0.34 }),
  buildStamp({ shouldBreach, isInternalHit }) {
    return {
      breachRadiusPx: shouldBreach || isInternalHit ? 24 : 0,
      breachStrength: shouldBreach || isInternalHit ? 0.92 : 0,
      internalRadiusPx: isInternalHit ? 54 : 0,
      internalDamageDelta: isInternalHit ? 0.36 : 0,
      crackRadiusPx: 94,
      crackRays: 5,
      crackStrength: 0.58,
      scorchRadiusPx: 105,
      scorchStrength: isInternalHit ? 0.88 : 0.72,
      heatRadiusPx: 46,
      heatStrength: 0.38,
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
  heatAdd: 38,
  ignitesOil: true,
  hitstopSec: Object.freeze({ normal: 0, breach: 0, guarded: 0 }),
  zoneDamage: Object.freeze({ normal: 0.016, guarded: 0.008, internal: 0.028 }),
  internalDamage: Object.freeze({ exposed: 0.020, shielded: 0.003, opticDirect: 0.08 }),
  buildStamp({ isInternalHit }) {
    return {
      breachRadiusPx: 0,
      breachStrength: 0,
      internalRadiusPx: isInternalHit ? 38 : 0,
      internalDamageDelta: isInternalHit ? 0.22 : 0,
      crackRadiusPx: 26,
      crackRays: 2,
      crackStrength: 0.26,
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
  heatAdd: 46,
  ignitesOil: true,
  hitstopSec: Object.freeze({ normal: 0.048, breach: 0.056, guarded: 0.042 }),
  zoneDamage: Object.freeze({ normal: 0.28, guarded: 0.16, internal: 0.36 }),
  internalDamage: Object.freeze({ exposed: 0.26, shielded: 0.09, opticDirect: 0.65 }),
  buildStamp({ isInternalHit, guarded }) {
    return {
      breachRadiusPx: guarded ? 64 : 84,
      breachStrength: 1.0,
      internalRadiusPx: isInternalHit ? (guarded ? 66 : 86) : 52,
      internalDamageDelta: isInternalHit ? 0.58 : 0.30,
      crackRadiusPx: guarded ? 148 : 196,
      crackRays: 10,
      crackStrength: 1.0,
      scorchRadiusPx: guarded ? 140 : 184,
      scorchStrength: 0.95,
      heatRadiusPx: 92,
      heatStrength: 1.0,
      heatRing: true,
      jaggedness: 0.54,
    };
  },
});

export const DESTRUCTION_TOOLS = Object.freeze(getDestructionToolIds());
