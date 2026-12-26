/**
 * destruction-physics.js — Zero-dependency 2D physics subsystem for Phase D4 Destruction Mode:
 *   1. Severed Limb / Part Dismemberment (`SeveredDebrisManager`) — tumbling 2D rigid sprites
 *      reusing existing GPU layer meshes/textures/damage masks (0 extra VRAM).
 *   2. 2D Ballistic Projectiles & Attached Ordnance (`OrdnanceManager`) — short parabolic flight,
 *      part-anchored & arm-sleeve-synced sticky charges, blinking countdowns, `brush_off` flinging,
 *      and concussive detonation callbacks.
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export const SEVERABLE_PARTS = Object.freeze({
  arm_left: Object.freeze({
    partId: "arm_left",
    parentId: "torso_base",
    socketLocal: Object.freeze([1255, 610]),
    popVx: 245,
    popVy: -190,
    spin: 3.4,
    side: "left",
    zone: "arm_left",
    requireLowActuator: true,
    integrityScale: 1.0,
  }),
  arm_right: Object.freeze({
    partId: "arm_right",
    parentId: "torso_base",
    socketLocal: Object.freeze([497, 610]),
    popVx: -245,
    popVy: -190,
    spin: -3.4,
    side: "right",
    zone: "arm_right",
    requireLowActuator: true,
    integrityScale: 1.0,
  }),
  tail_back: Object.freeze({
    partId: "tail_back",
    parentId: "legs_base",
    socketLocal: Object.freeze([876, 1495]),
    popVx: 330,
    popVy: -150,
    spin: 2.5,
    side: null,
    zone: "tail",
    requireLowActuator: false,
    integrityScale: 0.88,
  }),
  dorsal_fin: Object.freeze({
    partId: "dorsal_fin",
    parentId: "head_base",
    socketLocal: Object.freeze([876, 165]),
    popVx: 140,
    popVy: -420,
    spin: 5.4,
    side: null,
    zone: "fin",
    requireLowActuator: false,
    integrityScale: 0.65,
  }),
  jaw_lower: Object.freeze({
    partId: "jaw_lower",
    parentId: "head_base",
    socketLocal: Object.freeze([876, 368]),
    popVx: 95,
    popVy: 95,
    spin: 3.9,
    side: null,
    zone: "head",
    requireLowActuator: false,
    integrityScale: 0.78,
  }),
});

export const SEVERABLE_PART_IDS = Object.freeze(Object.keys(SEVERABLE_PARTS));

// ---------------------------------------------------------------------------
// 1. Severed Part / Tumbling 2D Debris Manager
// ---------------------------------------------------------------------------

export class SeveredDebrisManager {
  constructor() {
    this.severed = new Set();
    this.debris = [];
  }

  clear() {
    this.severed.clear();
    this.debris.length = 0;
  }

  isSevered(partId) {
    return this.severed.has(partId);
  }

  hasAnySevered() {
    return this.severed.size > 0;
  }

  hasActiveDebris() {
    return this.debris.length > 0;
  }

  getRenderList() {
    return this.debris;
  }

  getSnapshot() {
    return Array.from(this.severed);
  }

  spawnSeveredPart(partId, engine, opts = {}) {
    const cfg = SEVERABLE_PARTS[partId];
    if (!cfg || this.severed.has(partId)) return null;
    this.severed.add(partId);

    const layer = engine?.layerMap?.get(partId);
    const pivX = layer?.pivotPx ? layer.pivotPx[0] : (engine?.canvasWidth || 1752) * 0.5;
    const pivY = layer?.pivotPx ? layer.pivotPx[1] : (engine?.canvasHeight || 2336) * 0.4;
    const worldPivot =
      engine && typeof engine.transformLayerPoint === "function"
        ? engine.transformLayerPoint(partId, pivX, pivY)
        : { x: pivX, y: pivY };
    const initRot = layer?.pose?.rot || 0;
    const dirBias = typeof opts.dirX === "number" ? opts.dirX : 0;

    const item = {
      partId,
      pivotX: pivX,
      pivotY: pivY,
      x: worldPivot.x,
      y: worldPivot.y,
      vx: cfg.popVx + dirBias * 125,
      vy: cfg.popVy + (opts.extraVy || 0),
      rot: initRot,
      vrot: cfg.spin * (dirBias !== 0 && !cfg.side ? Math.sign(dirBias) : 1),
      gravity: 1920,
      opacity: 1.0,
      age: 0,
      maxAge: 2.6,
      sparkAcc: 0.35,
    };
    this.debris.push(item);
    return item;
  }

  update(dt, engine) {
    if (this.debris.length === 0) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const H = engine?.canvasHeight || 2336;
    const vfx = engine?.vfx;

    for (let i = this.debris.length - 1; i >= 0; i--) {
      const d = this.debris[i];
      d.age += safeDt;
      d.vy += d.gravity * safeDt;
      const drag = Math.exp(-0.42 * safeDt);
      d.vx *= drag;
      d.x += d.vx * safeDt;
      d.y += d.vy * safeDt;
      d.rot += d.vrot * safeDt;

      // Trailing sparks & smoke wisp as severed mechanical limb tumbles
      if (vfx && d.age < 1.35) {
        d.sparkAcc += safeDt * 7.5;
        if (d.sparkAcc >= 1.0) {
          d.sparkAcc -= 1.0;
          if (typeof vfx.spawnBreachLeak === "function") {
            vfx.spawnBreachLeak(d.x, d.y, d.age < 0.7 ? "spark" : "smoke", 0.85);
          }
        }
      }

      if (d.y > H * 0.94 || d.age > d.maxAge - 0.55) {
        d.opacity = clamp(d.opacity - safeDt * 2.1, 0, 1);
      }
      if (d.opacity <= 0.005 || d.age >= d.maxAge || d.y > H + 760) {
        this.debris.splice(i, 1);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. 2D Ballistic Projectile & Attached Sticky Ordnance Manager
// ---------------------------------------------------------------------------

export class OrdnanceManager {
  constructor() {
    this.items = [];
    this._nextId = 1;
    this._visuals = [];
  }

  clear() {
    this.items.length = 0;
    this._visuals.length = 0;
  }

  hasActiveOrdnance() {
    return this.items.length > 0;
  }

  getVisuals() {
    return this._visuals;
  }

  getFirstStuckBomb() {
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].state === "stuck") return this.items[i];
    }
    return null;
  }

  getStuckCount() {
    let n = 0;
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].state === "stuck") n++;
    }
    return n;
  }

  launchStickyBomb(ctrl, hit, rig, opts = {}) {
    if (!ctrl || !hit) return null;
    const target = ctrl._resolveTargetLayer(hit);
    if (!target) return null;

    const eng = ctrl.engine;
    const W = eng?.canvasWidth || 1752;
    const worldPt =
      eng && typeof eng.transformLayerPoint === "function"
        ? eng.transformLayerPoint(target.layerId, target.lx, target.ly)
        : { x: target.lx, y: target.ly };

    const fromRight = worldPt.x >= W * 0.5;
    const startX = worldPt.x + (fromRight ? 380 : -380);
    const startY = worldPt.y - 250;
    const flightDuration = clamp(opts.flightDuration ?? 0.18, 0.05, 0.5);
    const gravity = 1650;
    const vx = (worldPt.x - startX) / flightDuration;
    const vy = (worldPt.y - startY - 0.5 * gravity * flightDuration * flightDuration) / flightDuration;

    const item = {
      id: this._nextId++,
      kind: "sticky_bomb",
      state: "flying", // "flying" | "stuck" | "brushed"
      x: startX,
      y: startY,
      targetX: worldPt.x,
      targetY: worldPt.y,
      vx,
      vy,
      gravity,
      flightTime: 0,
      flightDuration,
      fuse: clamp(opts.fuseSec ?? 2.40, 0.4, 8.0),
      maxFuse: clamp(opts.fuseSec ?? 2.40, 0.4, 8.0),
      partId: target.layerId,
      lx: target.lx,
      ly: target.ly,
      zone: target.zone,
      fracX: hit.fracX ?? 0.5,
      fracY: hit.fracY ?? 0.5,
      sleeveT: undefined,
      sleeveS: undefined,
      rot: 0,
      vrot: fromRight ? -10.5 : 10.5,
      blinkPhase: 0,
      beepAcc: 0,
      brushProgress: 0,
      rig,
    };

    // Cap simultaneous active charges to keep rendering & physics crisp
    if (this.items.length >= 6) {
      this.items.shift();
    }
    this.items.push(item);

    // Working optics spot the incoming thrown bomb immediately (unless asleep)
    if (ctrl.hasWorkingVision() && rig?.stateName !== "sleeping") {
      ctrl.updateThreatPointer(worldPt.x, worldPt.y, true);
    }
    if (ctrl._canPlayToolSfx("dmg_sticky_throw", 0.06)) {
      ctrl.onSfx("dmg_sticky_throw", {});
    }
    return item;
  }

  _attachToPart(item, ctrl) {
    const eng = ctrl.engine;
    // Check if an actively guarding arm moved physically in front of the landing coordinates!
    if (eng && typeof eng.hitTestCanvasPoint === "function") {
      const liveHit = eng.hitTestCanvasPoint(item.targetX, item.targetY);
      const resolved = liveHit ? ctrl._resolveTargetLayer(liveHit) : null;
      if (resolved && !ctrl.debris.isSevered(resolved.layerId)) {
        item.partId = resolved.layerId;
        item.lx = resolved.lx;
        item.ly = resolved.ly;
        item.zone = resolved.zone;
        item.fracX = liveHit.fracX ?? item.fracX;
        item.fracY = liveHit.fracY ?? item.fracY;
      }
    }

    // If host part was severed mid-flight, let the charge tumble off harmlessly
    if (ctrl.debris.isSevered(item.partId)) {
      this.brushOff(item, item.vx >= 0 ? 1 : -1);
      return;
    }

    item.state = "stuck";
    item.rot = 0;
    item.vrot = 0;
    item.x = item.targetX;
    item.y = item.targetY;

    const armKey = item.partId === "arm_left" ? "left" : item.partId === "arm_right" ? "right" : null;
    if (armKey) {
      const pose = ctrl._armPoses?.[armKey] || "normal";
      const bone = ctrl._armBones?.[armKey]?.[pose] || ctrl._armBones?.[armKey]?.normal;
      if (bone && typeof ctrl._projectArmPoint === "function") {
        const uv = ctrl._projectArmPoint(bone, item.lx, item.ly);
        if (uv) {
          item.sleeveT = uv.t;
          item.sleeveS = uv.s;
        }
      }
    }

    if (ctrl._canPlayToolSfx("dmg_sticky_attach", 0.08)) {
      ctrl.onSfx("dmg_sticky_attach", {});
    }
    if (eng?.vfx?.spawnPartShortCircuit) {
      eng.vfx.spawnPartShortCircuit(item.x, item.y, 0.55);
    }
    if (ctrl._bubbleCooldown <= 0) {
      ctrl.onBubble("bomb_attached");
      ctrl._bubbleCooldown = 3.8;
    }
  }

  syncArmPose(layerId, bone, unprojectFn) {
    if (!bone || typeof unprojectFn !== "function") return;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      if (it.state === "stuck" && it.partId === layerId && it.sleeveT !== undefined && it.sleeveS !== undefined) {
        const pt = unprojectFn(bone, it.sleeveT, it.sleeveS);
        if (pt) {
          it.lx = pt.x;
          it.ly = pt.y;
        }
      }
    }
  }

  detachForSeveredPart(partId, dirX = 1) {
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      if (it.state === "stuck" && it.partId === partId) {
        this.brushOff(it, dirX);
      }
    }
  }

  brushOff(item, dirX = 1) {
    if (!item || item.state === "brushed") return false;
    const sign = dirX >= 0 ? 1 : -1;
    item.state = "brushed";
    item.vx = sign * 680;
    item.vy = -340;
    item.gravity = 1550;
    item.vrot = sign * 12.5;
    item.fuse = Math.min(item.fuse, 0.65);
    return true;
  }

  update(dt, ctrl, rig) {
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const eng = ctrl.engine;
    const W = eng?.canvasWidth || 1752;
    const H = eng?.canvasHeight || 2336;

    this._visuals.length = 0;

    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];

      if (it.state === "flying") {
        it.flightTime += safeDt;
        it.vy += it.gravity * safeDt;
        it.x += it.vx * safeDt;
        it.y += it.vy * safeDt;
        it.rot += it.vrot * safeDt;
        if (it.flightTime >= it.flightDuration) {
          this._attachToPart(it, ctrl);
        }
      } else if (it.state === "stuck") {
        if (ctrl.debris.isSevered(it.partId)) {
          this.brushOff(it, it.x >= W * 0.5 ? 1 : -1);
        } else {
          if (eng && typeof eng.transformLayerPoint === "function") {
            const pt = eng.transformLayerPoint(it.partId, it.lx, it.ly);
            it.x = pt.x;
            it.y = pt.y;
          }
          it.fuse -= safeDt;
          const urgency = clamp(1.0 - it.fuse / Math.max(0.1, it.maxFuse), 0, 1);
          const blinkHz = 2.6 + urgency * urgency * 9.5;
          it.blinkPhase += safeDt * blinkHz;
          it.beepAcc += safeDt * blinkHz;
          if (it.beepAcc >= 1.0) {
            it.beepAcc -= 1.0;
            if (ctrl._canPlayToolSfx("dmg_sticky_beep", 0.09)) {
              ctrl.onSfx("dmg_sticky_beep", { urgency });
            }
          }
          if (it.fuse <= 0) {
            this.items.splice(i, 1);
            ctrl._detonateStickyBomb(it, rig || it.rig);
            continue;
          }
        }
      } else if (it.state === "brushed") {
        it.vy += it.gravity * safeDt;
        it.x += it.vx * safeDt;
        it.y += it.vy * safeDt;
        it.rot += it.vrot * safeDt;
        it.fuse -= safeDt;
        if (it.fuse <= 0 || it.x < -300 || it.x > W + 300 || it.y > H + 300) {
          if (it.fuse <= 0 && eng?.vfx?.spawnDamageImpact && it.x > -180 && it.x < W + 180 && it.y < H + 180) {
            eng.vfx.spawnDamageImpact(it.x, it.y, { tool: "hammer", guarded: false, didBreach: false, dirX: Math.sign(it.vx) || 1 });
          }
          this.items.splice(i, 1);
          continue;
        }
      }

      const urgency = clamp(1.0 - it.fuse / Math.max(0.1, it.maxFuse), 0, 1);
      const blinkOn = it.state === "stuck" ? (Math.sin(it.blinkPhase * Math.PI * 2) > -0.15) : true;
      this._visuals.push({
        x: it.x,
        y: it.y,
        rot: it.rot,
        urgency,
        blinkOn,
        state: it.state,
      });
    }
  }
}
