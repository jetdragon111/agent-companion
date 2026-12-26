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
    socketLocal: Object.freeze([1340, 660]),
    popVx: 230,
    popVy: -175,
    spin: 3.1,
    side: "left",
    zone: "arm_left",
    requireLowActuator: true,
    integrityScale: 2.35,
    minVisualDamage: 0.16,
    dangling: Object.freeze([
      Object.freeze({ assetId: "wires_1", offset: Object.freeze([12, 8]), scale: 1.04, z: 28, flipX: false, oilDrip: false }),
      Object.freeze({ assetId: "hose_1", offset: Object.freeze([-12, 6]), scale: 0.90, z: 34, flipX: false, oilDrip: true }),
    ]),
  }),
  arm_right: Object.freeze({
    partId: "arm_right",
    parentId: "torso_base",
    socketLocal: Object.freeze([412, 660]),
    popVx: -230,
    popVy: -175,
    spin: -3.1,
    side: "right",
    zone: "arm_right",
    requireLowActuator: true,
    integrityScale: 2.35,
    minVisualDamage: 0.16,
    dangling: Object.freeze([
      Object.freeze({ assetId: "wires_2", offset: Object.freeze([-12, 8]), scale: 1.04, z: 28, flipX: true, oilDrip: false }),
      Object.freeze({ assetId: "hose_2", offset: Object.freeze([12, 6]), scale: 0.90, z: 34, flipX: true, oilDrip: true }),
    ]),
  }),
  leg_left: Object.freeze({
    partId: "leg_left",
    parentId: "pelvis_base",
    socketLocal: Object.freeze([1180, 1505]),
    popVx: 205,
    popVy: -145,
    spin: 2.7,
    side: "left",
    zone: "legs",
    requireLowActuator: false,
    integrityScale: 2.55,
    minVisualDamage: 0.16,
    dangling: Object.freeze([
      Object.freeze({ assetId: "hose_1", offset: Object.freeze([6, 6]), scale: 1.02, z: 16, flipX: false, oilDrip: true }),
      Object.freeze({ assetId: "wires_2", offset: Object.freeze([-14, 0]), scale: 0.86, z: 22, flipX: false, oilDrip: false }),
    ]),
  }),
  leg_right: Object.freeze({
    partId: "leg_right",
    parentId: "pelvis_base",
    socketLocal: Object.freeze([572, 1505]),
    popVx: -205,
    popVy: -145,
    spin: -2.7,
    side: "right",
    zone: "legs",
    requireLowActuator: false,
    integrityScale: 2.55,
    minVisualDamage: 0.16,
    dangling: Object.freeze([
      Object.freeze({ assetId: "hose_2", offset: Object.freeze([-6, 6]), scale: 1.02, z: 16, flipX: true, oilDrip: true }),
      Object.freeze({ assetId: "wires_1", offset: Object.freeze([14, 0]), scale: 0.86, z: 22, flipX: true, oilDrip: false }),
    ]),
  }),
  tail_back: Object.freeze({
    partId: "tail_back",
    parentId: "pelvis_base",
    socketLocal: Object.freeze([924, 1495]),
    popVx: 270,
    popVy: -155,
    spin: 2.3,
    side: null,
    zone: "tail",
    requireLowActuator: false,
    integrityScale: 2.05,
    minVisualDamage: 0.14,
    dangling: Object.freeze([
      Object.freeze({ assetId: "hose_2", offset: Object.freeze([0, 4]), scale: 0.96, z: 12, flipX: false, oilDrip: true }),
    ]),
  }),
  head_base: Object.freeze({
    partId: "head_base",
    parentId: "neck_collar",
    socketLocal: Object.freeze([876, 326]),
    popVx: 145,
    popVy: -320,
    spin: 4.2,
    side: null,
    zone: "head",
    requireLowActuator: false,
    integrityScale: 2.35,
    minVisualDamage: 0.16,
    attachedChildren: Object.freeze([
      "dorsal_fin",
      "mouth_inner",
      "jaw_lower",
      "eye_sclera_l",
      "eye_sclera_r",
      "eye_iris_l",
      "eye_iris_r",
      "eyelid_l",
      "eyelid_r",
      "brow_l",
      "brow_r",
    ]),
    debrisRenderChildren: Object.freeze([
      "dorsal_fin",
      "mouth_inner",
      "jaw_lower",
      "eye_sclera_l",
      "eye_sclera_r",
      "head_base",
      "brow_l",
      "brow_r",
    ]),
    dangling: Object.freeze([
      Object.freeze({ assetId: "wires_2", offset: Object.freeze([10, -16]), scale: 0.76, z: 54, flipX: false, oilDrip: false }),
      Object.freeze({ assetId: "strand_1", offset: Object.freeze([-30, -10]), scale: 0.72, z: 54, flipX: true, oilDrip: false }),
    ]),
  }),
  dorsal_fin: Object.freeze({
    partId: "dorsal_fin",
    parentId: "head_base",
    socketLocal: Object.freeze([876, 165]),
    popVx: 135,
    popVy: -380,
    spin: 5.0,
    side: null,
    zone: "fin",
    requireLowActuator: false,
    integrityScale: 1.25,
    minVisualDamage: 0.10,
    dangling: Object.freeze([]),
  }),
  jaw_lower: Object.freeze({
    partId: "jaw_lower",
    parentId: "head_base",
    socketLocal: Object.freeze([876, 374]),
    popVx: 95,
    popVy: 95,
    spin: 3.6,
    side: null,
    zone: "head",
    requireLowActuator: false,
    integrityScale: 1.75,
    minVisualDamage: 0.14,
    dangling: Object.freeze([
      Object.freeze({ assetId: "strand_1", offset: Object.freeze([22, 2]), scale: 0.54, z: 75, flipX: false, oilDrip: false }),
    ]),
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

  hasMovingDebris() {
    for (let i = 0; i < this.debris.length; i++) {
      const d = this.debris[i];
      if (!d.settled || d.restTimer >= d.restDuration) return true;
    }
    return false;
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

    // Capture intact attached child layers (e.g. brows/eyes/jaw/fin on head_base) BEFORE marking severed
    const renderPartIds = [];
    if (Array.isArray(cfg.debrisRenderChildren) && cfg.debrisRenderChildren.length > 0) {
      for (let i = 0; i < cfg.debrisRenderChildren.length; i++) {
        const cid = cfg.debrisRenderChildren[i];
        if (cid !== partId && this.severed.has(cid)) continue;
        if (!engine?.layerMap || engine.layerMap.has(cid)) {
          renderPartIds.push(cid);
        }
      }
    } else {
      renderPartIds.push(partId);
    }

    this.severed.add(partId);
    if (Array.isArray(cfg.attachedChildren)) {
      for (let i = 0; i < cfg.attachedChildren.length; i++) {
        this.severed.add(cfg.attachedChildren[i]);
      }
    }

    const layer = engine?.layerMap?.get(partId);
    let bb = layer?.activeBbox || layer?.def?.bbox || null;
    if (renderPartIds.length > 1 && engine?.layerMap) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < renderPartIds.length; i++) {
        const cl = engine.layerMap.get(renderPartIds[i]);
        const cbb = cl?.activeBbox || cl?.def?.bbox;
        if (!cbb) continue;
        if (cbb[0] < minX) minX = cbb[0];
        if (cbb[1] < minY) minY = cbb[1];
        if (cbb[2] > maxX) maxX = cbb[2];
        if (cbb[3] > maxY) maxY = cbb[3];
      }
      if (Number.isFinite(minX)) bb = [minX, minY, maxX, maxY];
    }
    const pivX = bb ? (bb[0] + bb[2]) * 0.5 : (layer?.pivotPx ? layer.pivotPx[0] : (engine?.canvasWidth || 1752) * 0.5);
    const pivY = bb ? (bb[1] + bb[3]) * 0.5 : (layer?.pivotPx ? layer.pivotPx[1] : (engine?.canvasHeight || 2336) * 0.4);
    const bw = bb ? Math.max(40, bb[2] - bb[0]) : 220;
    const bh = bb ? Math.max(40, bb[3] - bb[1]) : 220;
    // Resting vertical half-thickness when lying on the window floor so debris rests cleanly at bottom edge
    const restHalfHeight = clamp(Math.min(bw, bh) * 0.42, 46, 150);
    const worldPivot =
      engine && typeof engine.transformLayerPoint === "function"
        ? engine.transformLayerPoint(partId, pivX, pivY)
        : { x: pivX, y: pivY };
    const initRot = layer?.pose?.rot || 0;
    const dirBias = typeof opts.dirX === "number" ? opts.dirX : 0;

    const item = {
      partId,
      renderPartIds,
      pivotX: pivX,
      pivotY: pivY,
      x: worldPivot.x,
      y: worldPivot.y,
      vx: cfg.popVx + dirBias * 115,
      vy: cfg.popVy + (opts.extraVy || 0),
      rot: initRot,
      vrot: cfg.spin * (dirBias !== 0 && !cfg.side ? Math.sign(dirBias) : 1),
      gravity: 2050,
      restHalfHeight,
      settled: false,
      bounces: 0,
      restTimer: 0,
      restDuration: 4.8,
      fadeDuration: 1.1,
      opacity: 1.0,
      age: 0,
      sparkAcc: 0.35,
    };
    this.debris.push(item);
    return item;
  }

  update(dt, engine, onSfx = null) {
    if (this.debris.length === 0) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const W = engine?.canvasWidth || 1752;
    const H = engine?.canvasHeight || 2336;
    const floorY =
      engine && typeof engine.getVisibleFloorY === "function"
        ? engine.getVisibleFloorY()
        : H - 24;
    const vfx = engine?.vfx;

    for (let i = this.debris.length - 1; i >= 0; i--) {
      const d = this.debris[i];
      d.age += safeDt;

      if (!d.settled) {
        d.vy += d.gravity * safeDt;
        const airDrag = Math.exp(-0.38 * safeDt);
        d.vx *= airDrag;
        d.x += d.vx * safeDt;
        d.y += d.vy * safeDt;
        d.rot += d.vrot * safeDt;

        // Keep fallen limbs inside horizontal window bounds so they visibly land on the floor
        const minX = 110;
        const maxX = W - 110;
        if (d.x < minX) {
          d.x = minX;
          d.vx = Math.abs(d.vx) * 0.42;
        } else if (d.x > maxX) {
          d.x = maxX;
          d.vx = -Math.abs(d.vx) * 0.42;
        }

        // Floor impact & metallic bounce against the bottom window boundary
        const maxCenterY = floorY - d.restHalfHeight;
        if (d.y >= maxCenterY) {
          d.y = maxCenterY;
          if (d.vy > 210 && d.bounces < 2) {
            d.vy = -d.vy * 0.28;
            d.vx *= 0.52;
            d.vrot *= 0.45;
            d.bounces += 1;
            if (vfx && typeof vfx.spawnBreachLeak === "function") {
              vfx.spawnBreachLeak(d.x, floorY - 8, "spark", 0.9);
            }
            if (typeof onSfx === "function") {
              onSfx("touch_armor", {});
            }
          } else {
            d.vy = 0;
            d.vx *= 0.35;
            d.vrot *= 0.22;
            d.settled = true;
          }
        }
      } else {
        // Slide to a stop on the floor, rest for `restDuration` seconds, then fade away cleanly
        d.vx *= Math.exp(-9.5 * safeDt);
        d.vrot *= Math.exp(-11.0 * safeDt);
        d.x = clamp(d.x + d.vx * safeDt, 110, W - 110);
        d.rot += d.vrot * safeDt;
        d.y = floorY - d.restHalfHeight;
        d.restTimer += safeDt;
        if (d.restTimer > d.restDuration) {
          const fadeT = (d.restTimer - d.restDuration) / Math.max(0.1, d.fadeDuration);
          d.opacity = clamp(1.0 - fadeT, 0, 1);
        }
      }

      // Trailing sparks & smoke wisps while airborne & briefly after hitting the floor
      if (vfx && (!d.settled || d.restTimer < 1.6)) {
        d.sparkAcc += safeDt * (d.settled ? 2.4 : 6.8);
        if (d.sparkAcc >= 1.0) {
          d.sparkAcc -= 1.0;
          if (typeof vfx.spawnBreachLeak === "function") {
            vfx.spawnBreachLeak(d.x, d.y, !d.settled && d.age < 0.7 ? "spark" : "smoke", d.settled ? 0.55 : 0.85);
          }
        }
      }

      if (d.opacity <= 0.005 || d.age > 16.0) {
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

// ---------------------------------------------------------------------------
// 3. Severed-Socket Dangling Wire / Hydraulic Hose 3-Segment FK Pendulum Manager
// ---------------------------------------------------------------------------

export class DanglingCableManager {
  constructor() {
    this.items = [];
    this._time = 0;
  }

  clear() {
    this.items.length = 0;
  }

  hasActive() {
    return this.items.length > 0;
  }

  getRenderList() {
    return this.items;
  }

  spawnForSeveredPart(partId, engine, dirX = 1) {
    const cfg = SEVERABLE_PARTS[partId];
    if (!cfg || !Array.isArray(cfg.dangling) || cfg.dangling.length === 0) return;

    const parentId =
      cfg.parentId === "pelvis_base" && engine?.layerMap && !engine.layerMap.has("pelvis_base")
        ? "legs_base"
        : cfg.parentId;
    const [sx, sy] = cfg.socketLocal;
    const dAssets = engine?.manifest?.rigConfig?.destruction?.danglingAssets || {};

    for (let i = 0; i < cfg.dangling.length; i++) {
      const spec = cfg.dangling[i];
      const meta = dAssets[spec.assetId];
      const baseW = Number(meta?.width) || 140;
      const baseH = Number(meta?.height) || 300;
      const lx = sx + (spec.offset?.[0] || 0);
      const ly = sy + (spec.offset?.[1] || 0);
      const worldPt =
        engine && typeof engine.transformLayerPoint === "function"
          ? engine.transformLayerPoint(parentId, lx, ly)
          : { x: lx, y: ly };

      const sign = cfg.side === "left" ? 1 : cfg.side === "right" ? -1 : (Math.sign(dirX) || 1);
      const phaseSeed = (this.items.length + 1) * 2.17 + i * 1.43;
      this.items.push({
        partId,
        parentId,
        assetId: spec.assetId,
        lx,
        ly,
        width: baseW * (spec.scale || 1.0),
        height: baseH * (spec.scale || 1.0),
        z: typeof spec.z === "number" ? spec.z : 34,
        flipX: Boolean(spec.flipX),
        oilDrip: Boolean(spec.oilDrip),
        sideSign: sign,
        worldX: worldPt.x,
        worldY: worldPt.y,
        prevWorldX: worldPt.x,
        prevWorldY: worldPt.y,
        prevVx: 0,
        prevVy: 0,
        tipX: worldPt.x,
        tipY: worldPt.y + baseH * (spec.scale || 1.0) * 0.88,
        // 3-segment FK gravity pendulum state (mirrors tail_bend a0/a1/a2)
        a0: clamp(sign * (0.18 + i * 0.08), -0.65, 0.65),
        v0: sign * (4.0 + i * 1.2),
        a1: clamp(sign * 0.14, -0.55, 0.55),
        v1: sign * (3.2 + i * 1.0),
        a2: 0,
        v2: sign * 2.8,
        phase: phaseSeed,
        sparkAcc: 0.25 + i * 0.2,
        oilAcc: 0.15,
      });
    }
  }

  removeForParent(parentPartId) {
    if (!parentPartId) return;
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i].parentId === parentPartId) {
        this.items.splice(i, 1);
      }
    }
  }

  impulseAll(dv = 1.0) {
    const clamped = clamp(Number(dv) || 0, -5.0, 5.0);
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      it.v0 = clamp(it.v0 + clamped * 0.88, -7.2, 7.2);
      it.v1 = clamp(it.v1 + clamped * 0.68, -7.2, 7.2);
      it.v2 = clamp(it.v2 + clamped * 0.54, -7.2, 7.2);
    }
  }

  update(dt, engine) {
    if (this.items.length === 0) return;
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    if (safeDt <= 1e-5) return;
    this._time += safeDt;

    const vfx = engine?.vfx;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      const worldPt =
        engine && typeof engine.transformLayerPoint === "function"
          ? engine.transformLayerPoint(it.parentId, it.lx, it.ly)
          : { x: it.lx, y: it.ly };

      const vx = (worldPt.x - it.prevWorldX) / safeDt;
      const vy = (worldPt.y - it.prevWorldY) / safeDt;
      const ax = clamp((vx - it.prevVx) / safeDt, -3400, 3400);
      const ay = clamp((vy - it.prevVy) / safeDt, -3400, 3400);
      it.prevWorldX = worldPt.x;
      it.prevWorldY = worldPt.y;
      it.prevVx = vx;
      it.prevVy = vy;
      it.worldX = worldPt.x;
      it.worldY = worldPt.y;

      // Living secondary sway + responsive 2D parent-socket inertia (horizontal whip + breathing bounce)
      const swayDrive =
        Math.sin(this._time * 2.1 + it.phase) * 0.052 +
        Math.sin(this._time * 3.6 + it.phase * 1.4) * 0.024;
      const sign = it.sideSign || 1;
      const accelTorque = -ax * 0.0046 + ay * 0.0014 * sign;

      // Segment 0 (root out of socket)
      const acc0 = -20.5 * (it.a0 - swayDrive) - 3.0 * it.v0 + accelTorque;
      it.v0 = clamp(it.v0 + acc0 * safeDt, -7.2, 7.2);
      it.a0 = clamp(it.a0 + it.v0 * safeDt, -0.78, 0.78);

      // Segment 1 (mid bend lags segment 0)
      const acc1 = -16.5 * (it.a1 - it.a0 * 0.30) - 2.5 * it.v1 + accelTorque * 0.85 - it.v0 * 1.05;
      it.v1 = clamp(it.v1 + acc1 * safeDt, -7.2, 7.2);
      it.a1 = clamp(it.a1 + it.v1 * safeDt, -0.74, 0.74);

      // Segment 2 (frayed tip whips smoothly)
      const acc2 = -13.5 * (it.a2 - it.a1 * 0.28) - 2.1 * it.v2 + accelTorque * 0.65 - it.v1 * 0.92;
      it.v2 = clamp(it.v2 + acc2 * safeDt, -7.2, 7.2);
      it.a2 = clamp(it.a2 + it.v2 * safeDt, -0.70, 0.70);

      // Approximate world tip position along downward (0, 1) 3-segment FK chain
      const segL = it.height * 0.30;
      const th0 = it.a0;
      const th1 = th0 + it.a1;
      const th2 = th1 + it.a2;
      it.tipX = it.worldX - (Math.sin(th0) + Math.sin(th1) + Math.sin(th2)) * segL;
      it.tipY = it.worldY + (Math.cos(th0) + Math.cos(th1) + Math.cos(th2)) * segL;

      if (vfx && typeof vfx.spawnBreachLeak === "function") {
        it.sparkAcc += safeDt * 1.15;
        if (it.sparkAcc >= 1.0) {
          it.sparkAcc -= 1.0;
          vfx.spawnBreachLeak(it.tipX, it.tipY, "spark", 0.75);
        }
        if (it.oilDrip) {
          it.oilAcc += safeDt * 1.25;
          if (it.oilAcc >= 1.0) {
            it.oilAcc -= 1.0;
            vfx.spawnBreachLeak(it.tipX, it.tipY, "oil", 0.72);
          }
        }
      }
    }
  }
}
