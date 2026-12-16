/**
 * vfx.js — Zero-dependency WebGL2 2D particle VFX renderer for Mecha-Shark.
 *
 * All particles live in master canvas coordinates (1752x2336) and project via
 * the exact same ortho `viewProj` matrix as the character layers so smoke,
 * sparks, holographic data ticks, and sparkles stay anchored across camera presets.
 *
 * Particle shapes (uShape):
 *   0 = Soft smoke / steam puff
 *   1 = Jagged crackling electric arc (zigzag lightning bolt near vents)
 *   2 = Crisp 4-point star sparkle (used for `done` & pet/happy reactions; no rings)
 *   3 = Holographic data bar / scanline tick (used for `working`)
 *   4 = Tiny tapered flying spark fleck / hot ember
 */

const VFX_VERT_SRC = `#version 300 es
precision highp float;

in vec2  aCorner;    // Quad corner (-1..1, -1..1)
in vec2  aPos;       // Canvas pixel position
in vec2  aSize;      // Half-width, half-height in canvas pixels
in float aAngle;     // Rotation radians
in vec4  aColor;     // RGBA
in float aShape;     // 0=smoke, 1=jagged arc, 2=sparkle, 3=data, 4=spark fleck

uniform mat3 uViewProj;

out vec2  vLocal;
out vec4  vColor;
out float vShape;
out float vSeed;

void main() {
  float c = cos(aAngle);
  float s = sin(aAngle);
  vec2 scaled = aCorner * aSize;
  vec2 rot = vec2(scaled.x * c - scaled.y * s, scaled.x * s + scaled.y * c);
  vec3 clipPos = uViewProj * vec3(aPos + rot, 1.0);
  gl_Position = vec4(clipPos.xy, 0.0, 1.0);
  vLocal = aCorner;
  vColor = aColor;
  vShape = aShape;
  vSeed = fract(sin(aPos.x * 0.071 + aPos.y * 0.113 + aAngle * 9.37) * 43758.5453);
}
`;

const VFX_FRAG_SRC = `#version 300 es
precision highp float;

in vec2  vLocal;
in vec4  vColor;
in float vShape;
in float vSeed;

out vec4 outColor;

float hash1(float n) {
  return fract(sin(n) * 43758.5453123);
}

void main() {
  float shapeId = floor(vShape + 0.5);
  float alpha = 0.0;
  vec3 rgb = vColor.rgb;

  if (shapeId < 0.5) {
    // 0: Soft layered smoke / steam puff
    float r = length(vLocal);
    if (r > 1.0) discard;
    float puff = smoothstep(1.0, 0.12, r);
    float lobe = 0.85 + 0.15 * sin(vLocal.x * 4.5 + vLocal.y * 3.2);
    alpha = puff * puff * lobe * vColor.a;
  } else if (shapeId < 1.5) {
    // 1: Crisp jagged zigzag electric arc (piecewise linear lightning bolt along X)
    float u = (vLocal.x + 1.0) * 0.5; // 0..1 along bolt length
    float segs = 4.0;
    float f = u * segs;
    float idx = floor(f);
    float t = fract(f);
    float s0 = idx <= 0.5 ? 0.0 : (hash1(idx * 17.3 + vSeed * 91.7) * 2.0 - 1.0) * 0.62;
    float s1 = idx >= segs - 0.5 ? 0.0 : (hash1((idx + 1.0) * 17.3 + vSeed * 91.7) * 2.0 - 1.0) * 0.62;
    float boltY = mix(s0, s1, t);
    // Tiny secondary micro-kink for authentic crackle
    boltY += (hash1(floor(u * 10.0) * 29.1 + vSeed * 53.3) - 0.5) * 0.14 * sin(u * 3.14159);
    float dist = abs(vLocal.y - boltY);
    float endTaper = smoothstep(0.0, 0.12, u) * smoothstep(1.0, 0.88, u);
    float halo = exp(-dist * 7.5) * endTaper;
    float core = exp(-dist * 24.0) * endTaper;
    alpha = clamp(halo * 0.62 + core * 1.1, 0.0, 1.0) * vColor.a;
    rgb = mix(rgb, vec3(1.0, 0.99, 0.95), clamp(core * 1.15, 0.0, 1.0));
  } else if (shapeId < 2.5) {
    // 2: Crisp 4-point star sparkle (no ring)
    vec2 p = abs(vLocal);
    float crossH = exp(-p.y * 7.5) * smoothstep(1.0, 0.0, p.x);
    float crossV = exp(-p.x * 7.5) * smoothstep(1.0, 0.0, p.y);
    float center = exp(-dot(p, p) * 14.0);
    float star = clamp(crossH + crossV + center * 0.9, 0.0, 1.0);
    if (star < 0.02) discard;
    alpha = star * vColor.a;
    rgb = mix(rgb, vec3(1.0), center * 0.75);
  } else if (shapeId < 3.5) {
    // 3: Crisp holographic data bar / scanline tick
    vec2 p = abs(vLocal);
    if (p.x > 0.95 || p.y > 0.85) discard;
    float edgeX = smoothstep(0.95, 0.72, p.x);
    float edgeY = smoothstep(0.85, 0.45, p.y);
    float scan = 0.78 + 0.22 * sin(vLocal.x * 12.0);
    alpha = edgeX * edgeY * scan * vColor.a;
  } else {
    // 4: Tiny tapered hot ember / flying spark fleck (bright head at +X, sharp fading tail at -X)
    float tail = smoothstep(-1.0, 0.55, vLocal.x) * smoothstep(1.0, 0.65, vLocal.x);
    float halfThick = mix(0.18, 0.72, clamp((vLocal.x + 1.0) * 0.5, 0.0, 1.0));
    float dY = abs(vLocal.y) / max(0.08, halfThick);
    float body = exp(-dY * 3.6) * tail;
    float hotTip = exp(-dot(vLocal - vec2(0.55, 0.0), vLocal - vec2(0.55, 0.0)) * 12.0);
    alpha = clamp(body + hotTip * 0.8, 0.0, 1.0) * vColor.a;
    rgb = mix(rgb, vec3(1.0, 0.99, 0.92), clamp(hotTip + body * 0.45, 0.0, 1.0));
  }

  if (alpha < 0.005) discard;
  outColor = vec4(rgb, alpha);
}
`;

const MAX_PARTICLES = 320;
const INSTANCE_FLOATS = 10; // x, y, sx, sy, angle, r, g, b, a, shape

function rand(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

/** Organic soft-edge elliptical sample (denser near core, smooth natural taper outward). */
function randOrganicAura(cx, cy, rx, ry) {
  const ang = Math.random() * Math.PI * 2;
  // Bell-like radial distribution avoids any visible hard box or ring boundary
  const r = Math.pow(Math.random(), 0.72) * (0.35 + 0.65 * Math.random());
  return [
    Math.max(40, Math.min(1712, cx + Math.cos(ang) * rx * r)),
    Math.max(40, Math.min(2220, cy + Math.sin(ang) * ry * r)),
  ];
}

export class WebGL2ParticleVFX {
  constructor(gl) {
    this.gl = gl;
    this.particles = [];
    this.config = {
      headCrownVents: [[876, 148], [785, 178], [967, 178]],
      neckVents: [[736, 310], [1016, 310], [706, 392], [1046, 392]],
      shoulderVents: [[590, 445], [1162, 445]],
      serratusVents: [[548, 945], [1204, 945]],
      hipJointVents: [[658, 1410], [1094, 1410]],
      mouthVents: [[876, 358], [828, 354], [924, 354]],
      doneAura: [876, 760, 740, 1020],
      happySparkleAnchor: [876, 175],
      workingDataCenterX: 876,
      sleepWispRect: [940, 1060, 120, 185],
    };
    this.emitAccum = {
      smoke: 0,
      mouthSmoke: 0,
      spark: 0,
      sparkle: 0,
      data: 0,
      sleep: 0,
      wait: 0,
    };

    this._rebuildVentCaches();
    this._initGL();
  }

  _rebuildVentCaches() {
    const { headCrownVents, neckVents, shoulderVents, serratusVents, hipJointVents } = this.config;
    this._tier1Vents = [...headCrownVents, ...neckVents];
    this._tier2Vents = [...headCrownVents, ...neckVents, ...serratusVents];
    this._faultVents = [
      ...headCrownVents,
      ...shoulderVents,
      ...neckVents,
      ...serratusVents,
      ...hipJointVents,
    ];
  }

  setConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    this.config = { ...this.config, ...cfg };
    this._rebuildVentCaches();
  }

  _compile(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`VFX shader compile error: ${log}`);
    }
    return sh;
  }

  _initGL() {
    const gl = this.gl;
    const vs = this._compile(gl.VERTEX_SHADER, VFX_VERT_SRC);
    const fs = this._compile(gl.FRAGMENT_SHADER, VFX_FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`VFX program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = prog;
    this.uViewProj = gl.getUniformLocation(prog, "uViewProj");

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // Static unit quad corners (-1..1)
    const quadVerts = new Float32Array([
      -1, -1,  1, -1,  -1, 1,
       1, -1,  1,  1,  -1, 1,
    ]);
    this.quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
    const locCorner = gl.getAttribLocation(prog, "aCorner");
    gl.enableVertexAttribArray(locCorner);
    gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0);

    // Dynamic per-instance buffer
    this.instanceData = new Float32Array(MAX_PARTICLES * INSTANCE_FLOATS);
    this.instanceVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);

    const stride = INSTANCE_FLOATS * 4;
    const bindInst = (name, size, offsetFloats) => {
      const loc = gl.getAttribLocation(prog, name);
      if (loc < 0) return;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offsetFloats * 4);
      gl.vertexAttribDivisor(loc, 1);
    };
    bindInst("aPos", 2, 0);
    bindInst("aSize", 2, 2);
    bindInst("aAngle", 1, 4);
    bindInst("aColor", 4, 5);
    bindInst("aShape", 1, 9);

    gl.bindVertexArray(null);
  }

  _spawn(p) {
    if (this.particles.length >= MAX_PARTICLES) {
      this.particles.shift();
    }
    this.particles.push(p);
  }

  /** Burst celebratory sparkles on `done` entry (organic full-body aura, NO ring particles). */
  burstDoneSparkles(count = 24) {
    const [ax, ay, rx, ry] = this.config.doneAura;
    for (let i = 0; i < count; i++) {
      const isWhite = Math.random() < 0.35;
      const col = isWhite ? [0.94, 1.0, 0.96] : [0.20, 1.0, 0.54];
      const [sx, sy] = randOrganicAura(ax, ay, rx, ry);
      const sz = rand(30, 64);
      this._spawn({
        x: sx,
        y: sy,
        vx: rand(-55, 55),
        vy: rand(-150, -45),
        gravity: 16,
        drag: 0.96,
        sizeX: sz,
        sizeY: sz,
        grow: 0.30,
        angle: rand(0, Math.PI * 0.5),
        spin: rand(-1.3, 1.3),
        life: 0,
        maxLife: rand(0.75, 1.55),
        r: col[0],
        g: col[1],
        b: col[2],
        a: rand(0.85, 1.0),
        shape: 2,
        additive: true,
        twinkle: rand(6, 12),
      });
    }
  }

  /** Gentle warm sparkles when head-patted or high happiness. */
  spawnHappySparkle(cx = 876, cy = 175, count = 4) {
    for (let i = 0; i < count; i++) {
      const warmMint = Math.random() < 0.5;
      const col = warmMint ? [0.35, 1.0, 0.78] : [0.45, 0.94, 1.0];
      const sz = rand(22, 42);
      this._spawn({
        x: cx + rand(-180, 180),
        y: cy + rand(-70, 50),
        vx: rand(-28, 28),
        vy: rand(-110, -42),
        gravity: -8,
        drag: 0.97,
        sizeX: sz,
        sizeY: sz,
        grow: 0.22,
        angle: rand(0, Math.PI * 0.5),
        spin: rand(-1.1, 1.1),
        life: 0,
        maxLife: rand(0.75, 1.25),
        r: col[0],
        g: col[1],
        b: col[2],
        a: 0.94,
        shape: 2,
        additive: true,
        twinkle: 9.0,
      });
    }
  }

  /** Subtle warm sunny-gold sparkles when Antigravity awaits user choice / approval. */
  burstWaitingPrompt(count = 8) {
    const [cx, cy] = this.config.happySparkleAnchor || [876, 175];
    for (let i = 0; i < count; i++) {
      const isWhite = Math.random() < 0.35;
      const col = isWhite ? [1.0, 0.98, 0.88] : [1.0, 0.90, 0.42];
      const sz = rand(20, 36);
      this._spawn({
        x: cx + rand(-220, 220),
        y: cy + rand(-65, 95),
        vx: rand(-26, 26),
        vy: rand(-88, -32),
        gravity: -6,
        drag: 0.97,
        sizeX: sz,
        sizeY: sz,
        grow: 0.18,
        angle: rand(0, Math.PI * 0.5),
        spin: rand(-1.0, 1.0),
        life: 0,
        maxLife: rand(0.75, 1.35),
        r: col[0],
        g: col[1],
        b: col[2],
        a: 0.88,
        shape: 2,
        additive: true,
        twinkle: 7.5,
      });
    }
  }

  /** Instant burst of error crackling arcs, tiny sparks & smoke on `error` entry. */
  burstErrorFault() {
    const c = this.config;
    const vents = [
      ...c.headCrownVents,
      ...c.neckVents,
      ...c.shoulderVents,
      ...c.serratusVents,
      ...c.hipJointVents,
    ];
    for (let i = 0; i < 18; i++) {
      const [vx0, vy0] = vents[i % vents.length];
      this._spawnSpark(vx0, vy0, 3, 1.0);
    }
    for (let i = 0; i < 8; i++) {
      const [vx0, vy0] = vents[i % vents.length];
      this._spawnSmoke(vx0, vy0, 3, 1.0);
    }
    // Subtle initial dark wisp from the mouth
    const m0 = c.mouthVents[0] || [876, 358];
    this._spawnMouthSmoke(m0[0], m0[1]);
  }

  _spawnSmoke(x, y, tier, intensityScale = 1.0) {
    // tier 1 = mild steam, tier 2 = medium steam plume, tier 3 = dark error smoke
    const isError = tier >= 3;
    const isMed = tier === 2;
    const vis = 0.55 + 0.45 * intensityScale;
    const shade = isError ? rand(0.11, 0.24) : isMed ? rand(0.76, 0.90) : rand(0.84, 0.95);
    const sz = (isError ? rand(84, 140) : isMed ? rand(64, 108) : rand(50, 84)) * vis;
    this._spawn({
      x: x + rand(-42, 42),
      y: y + rand(-18, 14),
      vx: rand(-34, 34),
      vy: isError ? rand(-155, -88) : isMed ? rand(-128, -72) : rand(-105, -58),
      gravity: -20,
      drag: 0.985,
      sizeX: sz,
      sizeY: sz * rand(0.88, 1.15),
      grow: isError ? 1.12 : isMed ? 1.02 : 0.92,
      angle: rand(0, Math.PI * 2),
      spin: rand(-0.62, 0.62),
      life: 0,
      maxLife: isError ? rand(1.4, 2.3) : isMed ? rand(1.15, 1.85) : rand(1.0, 1.55),
      r: shade,
      g: shade * (isError ? 0.98 : 1.01),
      b: shade * (isError ? 1.02 : 1.05),
      a: (isError ? rand(0.56, 0.76) : isMed ? rand(0.40, 0.58) : rand(0.30, 0.44)) * vis,
      shape: 0,
      additive: false,
    });
  }

  /** Much lower-density dark smoke wisp seeping gently from the shark's mouth during `error`. */
  _spawnMouthSmoke(x, y) {
    const shade = rand(0.10, 0.22);
    const sz = rand(34, 58);
    this._spawn({
      x: x + rand(-36, 36),
      y: y + rand(-8, 10),
      vx: rand(-22, 22),
      vy: rand(-78, -42),
      gravity: -14,
      drag: 0.986,
      sizeX: sz,
      sizeY: sz * rand(0.85, 1.12),
      grow: 0.95,
      angle: rand(0, Math.PI * 2),
      spin: rand(-0.5, 0.5),
      life: 0,
      maxLife: rand(1.1, 1.8),
      r: shade,
      g: shade * 0.98,
      b: shade * 1.02,
      a: rand(0.20, 0.34),
      shape: 0,
      additive: false,
    });
  }

  /**
   * Spawn either a sharp crackling jagged electric arc (anchored briefly near a seam/vent)
   * or a cluster of tiny fast-flying tapered spark flecks.
   */
  _spawnSpark(x, y, tier, intensityScale = 1.0) {
    const isError = tier >= 3;
    const vis = 0.55 + 0.45 * intensityScale;
    const isArc = Math.random() < (isError ? 0.46 : 0.42);
    const isCyan = Math.random() < (isError ? 0.36 : 0.48);

    if (isArc) {
      // Crisp jagged zigzag electric arc crackling briefly near the vent
      const ang = rand(-Math.PI, Math.PI);
      const len = (isError ? rand(30, 58) : rand(20, 38)) * vis;
      const thick = (isError ? rand(14, 24) : rand(10, 18)) * vis;
      this._spawn({
        x: x + rand(-28, 28),
        y: y + rand(-18, 18),
        vx: Math.cos(ang) * rand(12, 42),
        vy: Math.sin(ang) * rand(12, 42) - 18,
        gravity: 0,
        drag: 0.92,
        sizeX: len,
        sizeY: thick,
        grow: 0.12,
        angle: ang,
        orientToVel: false,
        spin: rand(-1.5, 1.5),
        life: 0,
        maxLife: isError ? rand(0.08, 0.18) : rand(0.07, 0.14),
        r: isCyan ? 0.38 : 1.0,
        g: isCyan ? 0.90 : rand(0.54, 0.78),
        b: isCyan ? 1.0 : 0.16,
        a: (isError ? 0.96 : 0.85) * vis,
        shape: 1,
        additive: true,
        twinkle: 55.0,
      });
    } else {
      // Tiny fast-flying tapered ember-spark fleck (crisp needle with gravity arc)
      const ang = rand(-Math.PI * 0.95, -Math.PI * 0.05);
      const spd = isError ? rand(260, 560) : rand(170, 340);
      this._spawn({
        x: x + rand(-26, 26),
        y: y + rand(-14, 14),
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        gravity: 780,
        drag: 0.955,
        sizeX: (isError ? rand(13, 25) : rand(10, 18)) * vis,
        sizeY: (isError ? rand(2.6, 4.4) : rand(2.2, 3.6)) * vis,
        grow: -0.45,
        angle: ang,
        orientToVel: true,
        spin: 0,
        life: 0,
        maxLife: isError ? rand(0.22, 0.44) : rand(0.16, 0.34),
        r: isCyan ? 0.45 : 1.0,
        g: isCyan ? 0.94 : rand(0.46, 0.76),
        b: isCyan ? 1.0 : 0.14,
        a: (isError ? 0.98 : 0.86) * vis,
        shape: 4,
        additive: true,
      });
    }
  }

  _spawnWorkingData() {
    // Crisp, clearly visible amber-gold & cyan holographic data bars around head & upper shoulders
    const side = Math.random() < 0.5 ? -1 : 1;
    const x = this.config.workingDataCenterX + side * rand(160, 420);
    const y = rand(120, 620);
    const isGold = Math.random() < 0.68;
    const horiz = Math.random() < 0.72;
    this._spawn({
      x,
      y,
      vx: rand(-16, 16),
      vy: rand(-78, -32),
      gravity: 0,
      drag: 0.99,
      sizeX: horiz ? rand(32, 78) : rand(7, 11),
      sizeY: horiz ? rand(7.0, 11.5) : rand(24, 48),
      grow: 0.08,
      angle: 0,
      spin: 0,
      life: 0,
      maxLife: rand(0.85, 1.45),
      r: isGold ? 1.0 : 0.35,
      g: isGold ? 0.72 : 0.95,
      b: isGold ? 0.22 : 1.0,
      a: rand(0.64, 0.92),
      shape: 3,
      additive: true,
    });
  }

  /**
   * Step particle simulation & continuous emitters based on current rig state.
   * @param {number} dt
   * @param {{ state: string, overheatTier: number, overheatScale?: number, sleepy: number, happiness: number }} ctx
   */
  update(dt, ctx) {
    const safeDt = Math.min(dt, 0.05);
    const {
      state,
      overheatTier = 0,
      overheatScale = 1.0,
      sleepy = 0,
      happiness = 0,
    } = ctx || {};

    // Anatomical vent arrays (from manifest.rigConfig.vfx)
    const {
      mouthVents,
      doneAura,
      happySparkleAnchor,
      sleepWispRect,
    } = this.config;

    // Tier-specific cached vent distributions:
    //   T1: head crown + side neck collar fins
    //   T2: head crown + side neck collar fins + serratus
    //   T3 (error): head crown + shoulders + side neck collar fins + serratus + hip joints (+ low-density mouth smoke)
    const tier1Vents = this._tier1Vents;
    const tier2Vents = this._tier2Vents;
    const faultVents = this._faultVents;

    const effScale = overheatTier >= 3 ? 1.0 : Math.max(0.25, Math.min(1.0, overheatScale));

    // 1. Overheat & Error Smoke / Spark emitters
    if (overheatTier >= 1) {
      const baseSmokeRate = overheatTier >= 3 ? 12.2 : overheatTier === 2 ? 6.0 : 3.6;
      const vents = overheatTier >= 3 ? faultVents : overheatTier === 2 ? tier2Vents : tier1Vents;
      this.emitAccum.smoke += safeDt * baseSmokeRate * effScale;
      while (this.emitAccum.smoke >= 1.0) {
        this.emitAccum.smoke -= 1.0;
        const vent = vents[Math.floor(Math.random() * vents.length)];
        this._spawnSmoke(vent[0], vent[1], overheatTier, effScale);
      }
    } else {
      this.emitAccum.smoke = 0;
    }

    // Much lower-density dark smoke drifting out of the mouth during `error`
    if (overheatTier >= 3) {
      this.emitAccum.mouthSmoke += safeDt * 1.65;
      while (this.emitAccum.mouthSmoke >= 1.0) {
        this.emitAccum.mouthSmoke -= 1.0;
        const vent = mouthVents[Math.floor(Math.random() * mouthVents.length)];
        this._spawnMouthSmoke(vent[0], vent[1]);
      }
    } else {
      this.emitAccum.mouthSmoke = 0;
    }

    if (overheatTier >= 2) {
      const baseSparkRate = overheatTier >= 3 ? 18.0 : 4.7;
      const vents = overheatTier >= 3 ? faultVents : tier2Vents;
      this.emitAccum.spark += safeDt * baseSparkRate * effScale;
      while (this.emitAccum.spark >= 1.0) {
        this.emitAccum.spark -= 1.0;
        const vent = vents[Math.floor(Math.random() * vents.length)];
        this._spawnSpark(vent[0], vent[1], overheatTier, effScale);
        if (overheatTier === 2 && Math.random() < 0.12) {
          this._spawnSpark(vent[0], vent[1], overheatTier, effScale);
        }
      }
    } else {
      this.emitAccum.spark = 0;
    }

    // 2. Working holographic data ticks
    if (state === "working") {
      this.emitAccum.data += safeDt * 10.5;
      while (this.emitAccum.data >= 1.0) {
        this.emitAccum.data -= 1.0;
        this._spawnWorkingData();
      }
    }

    // 3. Done celebratory sparkles (wide organic body aura with zero box cutoff; no rings)
    if (state === "done") {
      this.emitAccum.sparkle += safeDt * 9.5;
      while (this.emitAccum.sparkle >= 1.0) {
        this.emitAccum.sparkle -= 1.0;
        const isWhite = Math.random() < 0.35;
        const [sx, sy] = randOrganicAura(doneAura[0], doneAura[1] + 20, doneAura[2] + 20, doneAura[3] + 20);
        const sz = rand(26, 56);
        this._spawn({
          x: sx,
          y: sy,
          vx: rand(-34, 34),
          vy: rand(-95, -32),
          gravity: 8,
          drag: 0.97,
          sizeX: sz,
          sizeY: sz,
          grow: 0.24,
          angle: rand(0, Math.PI * 0.5),
          spin: rand(-1.1, 1.1),
          life: 0,
          maxLife: rand(0.75, 1.4),
          r: isWhite ? 0.94 : 0.20,
          g: 1.0,
          b: isWhite ? 0.96 : 0.54,
          a: rand(0.80, 1.0),
          shape: 2,
          additive: true,
          twinkle: 9.0,
        });
      }
    } else if (happiness >= 72 && state === "idle" && sleepy < 0.2) {
      this.emitAccum.sparkle += safeDt * 1.1;
      while (this.emitAccum.sparkle >= 1.0) {
        this.emitAccum.sparkle -= 1.0;
        this.spawnHappySparkle(happySparkleAnchor[0], happySparkleAnchor[1], 1);
      }
    }

    // 4. Subtle sleepy floating wisps rising above the head when drowsy (5m) or sleeping (10m+)
    if (state === "sleeping" || state === "drowsy") {
      const wispRate = state === "sleeping" ? 1.35 : 0.95;
      const wispStrength = state === "sleeping" ? 1.0 : 0.72;
      this.emitAccum.sleep += safeDt * wispRate;
      while (this.emitAccum.sleep >= 1.0) {
        this.emitAccum.sleep -= 1.0;
        const sz = rand(18, 32);
        this._spawn({
          x: rand(sleepWispRect[0], sleepWispRect[1]),
          y: rand(sleepWispRect[2], sleepWispRect[3]),
          vx: rand(12, 28),
          vy: rand(-56, -28),
          gravity: -5,
          drag: 0.99,
          sizeX: sz,
          sizeY: sz,
          grow: 0.48,
          angle: 0,
          spin: 0.35,
          life: 0,
          maxLife: rand(1.7, 2.6),
          r: state === "sleeping" ? 0.46 : 0.56,
          g: state === "sleeping" ? 0.74 : 0.86,
          b: 1.0,
          a: (state === "sleeping" ? 0.42 : 0.38) * wispStrength,
          shape: 0,
          additive: true,
        });
      }
    }

    // 4b. Gentle attentive beacon sparkles while waiting for user input or permission
    if (state === "waiting") {
      this.emitAccum.wait += safeDt * 2.2;
      while (this.emitAccum.wait >= 1.0) {
        this.emitAccum.wait -= 1.0;
        this.burstWaitingPrompt(1);
      }
    }

    // 5. Integrate active particles (O(1) swap-and-pop expiry)
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += safeDt;
      if (p.life >= p.maxLife) {
        const lastIdx = this.particles.length - 1;
        if (i !== lastIdx) this.particles[i] = this.particles[lastIdx];
        this.particles.pop();
        continue;
      }
      p.vy += p.gravity * safeDt;
      const damp = Math.pow(p.drag, safeDt * 60);
      p.vx *= damp;
      p.vy *= damp;
      p.x += p.vx * safeDt;
      p.y += p.vy * safeDt;
      if (p.orientToVel) {
        p.angle = Math.atan2(p.vy, p.vx);
      } else {
        p.angle += p.spin * safeDt;
      }
    }
  }

  _drawBatch(viewProj, additiveFlag) {
    const gl = this.gl;
    let count = 0;
    const buf = this.instanceData;

    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!!p.additive !== additiveFlag) continue;

      const t = p.life / p.maxLife;
      const fadeIn = Math.min(1.0, t / 0.16);
      const fadeOut = 1.0 - Math.pow(Math.max(0, (t - 0.35) / 0.65), 1.6);
      const twinkle = p.twinkle ? 0.72 + 0.28 * Math.sin(p.life * p.twinkle) : 1.0;
      const alpha = p.a * fadeIn * fadeOut * twinkle;
      if (alpha <= 0.004) continue;

      const scale = Math.max(0.15, 1.0 + p.grow * t);
      const base = count * INSTANCE_FLOATS;
      buf[base + 0] = p.x;
      buf[base + 1] = p.y;
      buf[base + 2] = p.sizeX * scale;
      buf[base + 3] = p.sizeY * scale;
      buf[base + 4] = p.angle;
      buf[base + 5] = p.r;
      buf[base + 6] = p.g;
      buf[base + 7] = p.b;
      buf[base + 8] = alpha;
      buf[base + 9] = p.shape;
      count++;
      if (count >= MAX_PARTICLES) break;
    }

    if (count === 0) return;

    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uViewProj, false, viewProj);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, count * INSTANCE_FLOATS));

    if (additiveFlag) {
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    gl.bindVertexArray(null);
  }

  render(viewProj) {
    if (this.particles.length === 0) return;
    // Draw standard-alpha smoke first, then additive sparks/sparkles/data on top
    this._drawBatch(viewProj, false);
    this._drawBatch(viewProj, true);
  }
}
