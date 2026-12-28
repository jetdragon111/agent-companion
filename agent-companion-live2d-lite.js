//@name agent_companion_live2d_lite
//@display-name Agent Companion
//@version 1.5.1
//@api 3.0
//@link https://github.com/jetdragon111/agent-companion
//@update-url https://raw.githubusercontent.com/jetdragon111/agent-companion/risuai-dist/agent-companion-live2d-lite.js

(async () => {
  'use strict';

  // ===========================================================================
  // 1. Embedded Lite Character Packs (Canonical cropRect + Compact WebP)
  // ===========================================================================
  const EMBEDDED_DATA = {
  "mode": "remote",
  "assetBaseUrl": "https://raw.githubusercontent.com/jetdragon111/agent-companion/risuai-dist/",
  "defaultCharacter": "mecha_shark",
  "characters": [{"id":"mecha_shark","label":"Mecha-Shark","file":"assets-mecha_shark.json","version":"46509d86e7","kb":566},{"id":"quasar","label":"Quasar","file":"assets-quasar.json","version":"4978c05aa9","kb":512}],
  "packs": {}
};

  // ===========================================================================
  // 2. Zero-Dependency WebGL2 2.5D Engine (vfx + sfx + engine + rig)
  // ===========================================================================
// --- Bundled from live2d/viewer/vfx.js ---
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
 *   5 = Sharp polygonal metallic armor shard / chip (destruction impact)
 *   6 = Unified cel-shaded 2D metaball fluid (oil/fuel leaks, surface rivulets, pressurized jets)
 *   7 = Crisp expanding kinetic impact shockwave ring (hammer / railgun)
 */

const FLUID_FIELD_FRAG_SRC = `#version 300 es
precision highp float;

in vec2  vLocal;
in vec4  vColor;

out vec4 outColor;

void main() {
  float r2 = dot(vLocal, vLocal);
  if (r2 >= 1.0) discard;
  // Smooth C1 Wyvill metaball kernel: adjacent fluid blobs merge into cohesive streams & hanging beads
  float k = 1.0 - r2;
  float field = k * k * vColor.a;
  outColor = vec4(field, 0.0, 0.0, 1.0);
}
`;

const FLUID_COMP_VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[6] = vec2[6](
  vec2(-1.0, -1.0), vec2( 1.0, -1.0), vec2(-1.0,  1.0),
  vec2( 1.0, -1.0), vec2( 1.0,  1.0), vec2(-1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FLUID_COMP_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uFluidTex;
uniform vec2 uTexelSize;

out vec4 outColor;

void main() {
  vec4 c = texture(uFluidTex, vUv);
  float f = c.r;
  float fw = clamp(fwidth(f), 0.012, 0.055);
  if (f < 0.30 - fw) discard;

  // Smooth bilinear 4-tap gradient -> authentic 2.5D curved liquid meniscus normal
  float fL = texture(uFluidTex, vUv - vec2(uTexelSize.x, 0.0)).r;
  float fR = texture(uFluidTex, vUv + vec2(uTexelSize.x, 0.0)).r;
  float fD = texture(uFluidTex, vUv - vec2(0.0, uTexelSize.y)).r;
  float fU = texture(uFluidTex, vUv + vec2(0.0, uTexelSize.y)).r;
  vec2 grad = vec2(fR - fL, fU - fD);

  // Silky anti-aliased silhouette + thin crisp dark oil edge (no blocky thick black pixel halo)
  float alpha = smoothstep(0.32 - fw, 0.32 + fw * 1.25, f);
  float inkEdge = 1.0 - smoothstep(0.34 + fw * 0.4, 0.40 + fw * 1.35, f);

  // 2.5D curved liquid dome normal with grazing upper-left key light so ONLY the curved meniscus
  // catches a thin crisp wet specular crescent (never flooding the flat center with grey!)
  vec3 N = normalize(vec3(-grad.x * 7.8, -grad.y * 7.8, 0.52));
  vec3 L = normalize(vec3(-0.78, 0.62, 0.24));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H = normalize(L + V);
  float ndoth = max(0.0, dot(N, H));

  // Rich dark glossy crude / hydraulic motor oil palette (warm translucent amber edge -> deep glossy black core)
  float thickness = clamp((f - 0.34) * 1.15, 0.0, 1.0);
  vec3 thinOil = vec3(0.155, 0.102, 0.058);
  vec3 deepOil = vec3(0.032, 0.036, 0.045);
  vec3 baseCol = mix(thinOil, deepOil, smoothstep(0.0, 0.68, thickness));

  // Delicate dark petrol-iridescent sheen strictly along curved grazing slopes
  float edgeCurve = clamp(length(grad) * 6.0, 0.0, 1.0);
  float sheenBand = smoothstep(0.66, 0.86, ndoth) * (1.0 - smoothstep(0.89, 0.96, ndoth)) * edgeCurve;
  vec3 iridescence = vec3(0.12, 0.22, 0.30) * 0.55 +
                     vec3(0.20, 0.14, 0.22) * (0.5 + 0.5 * sin(f * 10.0 + vUv.x * 20.0));
  baseCol += iridescence * sheenBand * 0.34;

  // Thin crisp wet specular glint strictly along upper-left liquid meniscus
  float celSpec = smoothstep(0.905, 0.965, ndoth) * smoothstep(0.12, 0.45, edgeCurve);
  baseCol = mix(baseCol, vec3(0.76, 0.80, 0.86), celSpec * 0.62);

  // Subtle cool-amber opposite bounce rim so glossy black oil separates cleanly over dark synthetic muscle
  float bounce = smoothstep(0.32, 0.72, max(0.0, dot(N, normalize(vec3(0.68, -0.62, 0.28))))) * edgeCurve;
  baseCol += vec3(0.16, 0.14, 0.12) * bounce * 0.34;

  vec3 inkCol = vec3(0.015, 0.017, 0.022);
  vec3 finalRgb = mix(baseCol, inkCol, inkEdge * 0.72);
  float finalAlpha = alpha * mix(0.82, 0.95, smoothstep(0.36, 0.70, f));
  outColor = vec4(finalRgb, finalAlpha);
}
`;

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
    float halo = exp(-dist * 5.6) * endTaper;
    float core = exp(-dist * 20.0) * endTaper;
    alpha = clamp(halo * 0.80 + core * 1.15, 0.0, 1.0) * vColor.a;
    rgb = mix(rgb, vec3(1.0, 0.99, 0.94), clamp(core * 0.72, 0.0, 1.0));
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
  } else if (shapeId < 4.5) {
    // 4: Tiny tapered hot ember / flying spark fleck (bright head at +X, sharp fading tail at -X)
    float tail = smoothstep(-1.0, 0.55, vLocal.x) * smoothstep(1.0, 0.65, vLocal.x);
    float halfThick = mix(0.18, 0.72, clamp((vLocal.x + 1.0) * 0.5, 0.0, 1.0));
    float dY = abs(vLocal.y) / max(0.08, halfThick);
    float body = exp(-dY * 3.6) * tail;
    float hotTip = exp(-dot(vLocal - vec2(0.55, 0.0), vLocal - vec2(0.55, 0.0)) * 12.0);
    alpha = clamp(body * 1.15 + hotTip * 0.85, 0.0, 1.0) * vColor.a;
    rgb = mix(rgb, vec3(1.0, 0.99, 0.92), clamp(hotTip * 0.65 + body * 0.25, 0.0, 1.0));
  } else if (shapeId < 5.5) {
    // 5: Sharp angular polygonal metallic armor shard with subtle metallic edge highlight
    vec2 p = vLocal;
    float slant = p.x * 0.32 + p.y * 0.82;
    float d1 = abs(p.y + p.x * (0.25 + 0.35 * vSeed));
    float d2 = abs(p.x - p.y * (0.18 - 0.30 * vSeed));
    float poly = max(d1 * 1.35, d2 * 1.05);
    if (poly > 0.92) discard;
    float mask = smoothstep(0.92, 0.76, poly);
    float glint = smoothstep(0.25, 0.78, slant) * 0.35;
    rgb = clamp(rgb + vec3(glint), 0.0, 1.0);
    alpha = mask * vColor.a;
  } else {
    // 7: Crisp expanding kinetic shockwave ring (hammer slam / railgun entry / guard deflection)
    float r = length(vLocal);
    if (r > 1.0) discard;
    float ring = exp(-pow((r - 0.76) * 8.5, 2.0));
    float innerCore = exp(-r * r * 14.0) * 0.35;
    alpha = clamp(ring + innerCore, 0.0, 1.0) * vColor.a;
    rgb = mix(rgb, vec3(1.0), ring * 0.45);
  }

  if (alpha < 0.005) discard;
  outColor = vec4(rgb, alpha);
}
`;

const MAX_PARTICLES = 420;
const MAX_FLUID_BLOBS = 180;
const INSTANCE_FLOATS = 10; // x, y, sx, sy, angle, r, g, b, a, shape

const DEFAULT_VFX_CONFIG = Object.freeze({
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
});

function rand(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

/**
 * Organic silhouette-framing elliptical aura sample written into `out` (zero allocation).
 * Uses asymmetric canvas-safe vertical radii and an outer-weighted radial profile so `done`
 * sparkles frame the whole character (head, shoulders/wings, sides, body) instead of clumping
 * on the torso center or piling up on top-edge clamp boundaries.
 */
function randOrganicAuraInto(cx, cy, rx, ry, canvasW, canvasH, out) {
  const ang = Math.random() * Math.PI * 2;
  const sinA = Math.sin(ang);
  const cosA = Math.cos(ang);
  const rxSafe = Math.max(80, Math.min(rx, cx - 50, canvasW - 50 - cx));
  const rySafe = sinA < 0
    ? Math.max(80, Math.min(ry, cy - 55))
    : Math.max(80, Math.min(ry, canvasH - 120 - cy));
  const radial =
    Math.random() < 0.16
      ? Math.sqrt(Math.random()) * 0.42
      : 0.38 + 0.62 * Math.pow(Math.random(), 0.58);
  const r = radial * (0.90 + 0.16 * Math.random());
  out[0] = Math.max(40, Math.min(canvasW - 40, cx + cosA * rxSafe * r));
  out[1] = Math.max(40, Math.min(canvasH - 110, cy + sinA * rySafe * r));
}

class WebGL2ParticleVFX {
  constructor(gl) {
    this.gl = gl;
    this.particles = [];
    this._pool = [];
    this._evictIdx = 0;
    this._auraOut = [0, 0];
    this._addScratch = new Float32Array(MAX_PARTICLES * INSTANCE_FLOATS);
    this._fluidScratch = new Float32Array(MAX_FLUID_BLOBS * INSTANCE_FLOATS);
    this._fluidTime = 0;
    this._fluidIdleFrames = 0;
    this._fluidFbo = null;
    this._fluidTex = null;
    this._fluidW = 0;
    this._fluidH = 0;
    this._bodyOffScratch = { dx: 0, dy: 0 };
    this._resolveLayerPoint = null;
    this.canvasWidth = 1752;
    this.canvasHeight = 2336;
    this.theme = "shark";
    this.config = { ...DEFAULT_VFX_CONFIG };
    this.emitAccum = {
      smoke: 0,
      mouthSmoke: 0,
      spark: 0,
      sparkle: 0,
      data: 0,
      sleep: 0,
      wait: 0,
      think: 0,
    };

    this._rebuildVentCaches();
    this._initGL();
  }

  clear() {
    while (this.particles.length > 0) {
      if (this._pool.length < MAX_PARTICLES) {
        this._pool.push(this.particles.pop());
      } else {
        this.particles.pop();
      }
    }
    this._evictIdx = 0;
    for (const k of Object.keys(this.emitAccum)) {
      this.emitAccum[k] = 0;
    }
    this.disposeFluidFbo();
  }

  setLayerPointResolver(fn) {
    this._resolveLayerPoint = typeof fn === "function" ? fn : null;
  }

  clearFluid() {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      if (this.particles[i].shape === 6) {
        const p = this.particles[i];
        const lastIdx = this.particles.length - 1;
        if (i !== lastIdx) this.particles[i] = this.particles[lastIdx];
        this.particles.pop();
        if (this._pool.length < MAX_PARTICLES) this._pool.push(p);
      }
    }
    this.disposeFluidFbo();
  }

  disposeFluidFbo() {
    const gl = this.gl;
    if (!gl) return;
    if (this._fluidTex) { gl.deleteTexture(this._fluidTex); this._fluidTex = null; }
    if (this._fluidFbo) { gl.deleteFramebuffer(this._fluidFbo); this._fluidFbo = null; }
    this._fluidW = 0;
    this._fluidH = 0;
    this._fluidIdleFrames = 0;
  }

  _ensureFluidFbo() {
    const gl = this.gl;
    if (!gl) return false;
    const vpW = Math.max(1, gl.drawingBufferWidth || gl.canvas?.width || 640);
    const vpH = Math.max(1, gl.drawingBufferHeight || gl.canvas?.height || 640);
    // 1/2 viewport resolution (clamped 280..512): single-channel R8 saves 75% VRAM (<= 0.25 MB temporary)
    // and auto-disposes to 0 MB after 3s idle or on Repair
    const fw = Math.max(280, Math.min(512, Math.round(vpW / 2)));
    const fh = Math.max(280, Math.min(512, Math.round(vpH / 2)));
    if (this._fluidFbo && this._fluidTex && this._fluidW === fw && this._fluidH === fh) {
      return true;
    }
    this.disposeFluidFbo();
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, fw, fh, 0, gl.RED, gl.UNSIGNED_BYTE, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    let ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (!ok) {
      // Fallback to RGBA8 on exotic drivers that reject R8 render targets
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return false;
    }
    this._fluidTex = tex;
    this._fluidFbo = fbo;
    this._fluidW = fw;
    this._fluidH = fh;
    return true;
  }

  _rebuildVentCaches() {
    const { headCrownVents, neckVents, shoulderVents, serratusVents, hipJointVents, mouthVents } = this.config;
    const tag = (arr, layerId) => (arr || []).map((v) => [v[0], v[1], layerId]);
    const headTagged = tag(headCrownVents, "head_base");
    const neckTagged = tag(neckVents, "neck_collar");
    const shoulderTagged = tag(shoulderVents, "torso_base");
    const serratusTagged = tag(serratusVents, "torso_base");
    const hipTagged = tag(hipJointVents, "pelvis_base");
    this._mouthVentsTagged = tag(mouthVents, "head_base");
    this._tier1Vents = [...headTagged, ...neckTagged];
    this._tier2Vents = [...headTagged, ...neckTagged, ...serratusTagged];
    this._faultVents = [
      ...headTagged,
      ...shoulderTagged,
      ...neckTagged,
      ...serratusTagged,
      ...hipTagged,
    ];
  }

  /**
   * Resolve a canonical vent `[lx, ly, hostLayerId]` through the live layer transform so smoke,
   * sparks, and steam stay welded to the body even when slumped 545px down after 2-leg severance,
   * and vanish cleanly if the host layer (e.g. `head_base`) has been severed.
   */
  _resolveVentPoint(vent) {
    if (!vent) return null;
    const vx = vent[0];
    const vy = vent[1];
    const layerId = vent[2] || "torso_base";
    if (!this._resolveLayerPoint) return { x: vx, y: vy };
    let pt = this._resolveLayerPoint(layerId, vx, vy);
    if (!pt && layerId === "pelvis_base") {
      pt = this._resolveLayerPoint("legs_base", vx, vy);
    }
    return pt;
  }

  _getBodyOffset() {
    const out = this._bodyOffScratch;
    if (!this._resolveLayerPoint) {
      out.dx = 0;
      out.dy = 0;
      return out;
    }
    const pt = this._resolveLayerPoint("torso_base", 876, 760);
    if (!pt) {
      out.dx = 0;
      out.dy = 0;
      return out;
    }
    out.dx = pt.x - 876;
    out.dy = pt.y - 760;
    return out;
  }

  setConfig(cfg, opts = {}) {
    this.config = {
      ...DEFAULT_VFX_CONFIG,
      ...(cfg && typeof cfg === "object" ? cfg : {}),
    };
    this._rebuildVentCaches();
    if (typeof opts.canvasWidth === "number") this.canvasWidth = opts.canvasWidth;
    if (typeof opts.canvasHeight === "number") this.canvasHeight = opts.canvasHeight;
    if (typeof opts.theme === "string") this.theme = opts.theme;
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

    // Unified 2D Metaball Fluid shaders (reuses `vao` & `instanceVbo` for field accumulation)
    const fvs = this._compile(gl.VERTEX_SHADER, VFX_VERT_SRC);
    const ffs = this._compile(gl.FRAGMENT_SHADER, FLUID_FIELD_FRAG_SRC);
    const fProg = gl.createProgram();
    gl.attachShader(fProg, fvs);
    gl.attachShader(fProg, ffs);
    gl.linkProgram(fProg);
    if (!gl.getProgramParameter(fProg, gl.LINK_STATUS)) {
      throw new Error(`Fluid field program link error: ${gl.getProgramInfoLog(fProg)}`);
    }
    gl.deleteShader(fvs);
    gl.deleteShader(ffs);
    this.fluidFieldProgram = fProg;
    this.uFluidViewProj = gl.getUniformLocation(fProg, "uViewProj");

    const cvs = this._compile(gl.VERTEX_SHADER, FLUID_COMP_VERT_SRC);
    const cfs = this._compile(gl.FRAGMENT_SHADER, FLUID_COMP_FRAG_SRC);
    const cProg = gl.createProgram();
    gl.attachShader(cProg, cvs);
    gl.attachShader(cProg, cfs);
    gl.linkProgram(cProg);
    if (!gl.getProgramParameter(cProg, gl.LINK_STATUS)) {
      throw new Error(`Fluid composite program link error: ${gl.getProgramInfoLog(cProg)}`);
    }
    gl.deleteShader(cvs);
    gl.deleteShader(cfs);
    this.fluidCompProgram = cProg;
    this.uFluidTex = gl.getUniformLocation(cProg, "uFluidTex");
    this.uFluidTexelSize = gl.getUniformLocation(cProg, "uTexelSize");
    this.fluidCompVao = gl.createVertexArray();
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    this.disposeFluidFbo();
    if (this.quadVbo) { gl.deleteBuffer(this.quadVbo); this.quadVbo = null; }
    if (this.instanceVbo) { gl.deleteBuffer(this.instanceVbo); this.instanceVbo = null; }
    if (this.vao) { gl.deleteVertexArray(this.vao); this.vao = null; }
    if (this.fluidCompVao) { gl.deleteVertexArray(this.fluidCompVao); this.fluidCompVao = null; }
    if (this.program) { gl.deleteProgram(this.program); this.program = null; }
    if (this.fluidFieldProgram) { gl.deleteProgram(this.fluidFieldProgram); this.fluidFieldProgram = null; }
    if (this.fluidCompProgram) { gl.deleteProgram(this.fluidCompProgram); this.fluidCompProgram = null; }
    this.clear();
  }

  _allocSlot(
    x, y, vx, vy, gravity, drag, sizeX, sizeY, grow, angle,
    orientToVel, spin, maxLife, r, g, b, a, shape, additive, twinkle = 0
  ) {
    let slot;
    let append = true;
    if (this.particles.length >= MAX_PARTICLES) {
      // Rotate eviction cursor in-place so newly spawned bursts never overwrite themselves
      if (this._evictIdx >= this.particles.length) this._evictIdx = 0;
      slot = this.particles[this._evictIdx];
      this._evictIdx = (this._evictIdx + 1) % this.particles.length;
      append = false;
    } else if (this._pool.length > 0) {
      slot = this._pool.pop();
    } else {
      slot = {};
    }
    slot.x = x;
    slot.y = y;
    slot.vx = vx;
    slot.vy = vy;
    slot.gravity = gravity;
    slot.logDrag = Math.log(drag) * 60;
    slot.sizeX = sizeX;
    slot.sizeY = sizeY;
    slot.grow = grow;
    slot.angle = angle;
    slot.orientToVel = orientToVel;
    slot.spin = spin;
    slot.life = 0;
    slot.maxLife = maxLife;
    slot.r = r;
    slot.g = g;
    slot.b = b;
    slot.a = a;
    slot.shape = shape;
    slot.additive = additive;
    slot.twinkle = twinkle;
    slot.clingLayerId = null;
    slot.clingLx = 0;
    slot.clingLy = 0;
    slot.clingTime = 0;
    slot.clingVy = 0;
    slot.clingWobble = 0;
    slot.stretchFactor = 0;
    if (append) {
      this.particles.push(slot);
    }
    return slot;
  }

  /**
   * Unified 2D cel-shaded metaball fluid blob spawner (shared by belly fuel leaks, ruptures,
   * limb hydraulic drips, and severed joint sprays). Supports optional armor-clinging rivulets
   * that slowly trickle down a moving layer before pinching off into gravity freefall.
   */
  _spawnFluidBlob(x, y, vx, vy, opts = {}) {
    const radius = opts.radius ?? rand(17, 25);
    const maxLife = opts.maxLife ?? rand(0.95, 1.55);
    const gravity = opts.gravity ?? 780;
    const drag = opts.drag ?? 0.992;
    const density = opts.density ?? 0.92;
    const isSurface = Boolean(opts.anchor && opts.clingSec > 0);
    const slot = this._allocSlot(
      x, y, vx, vy,
      gravity, drag, radius, radius * (opts.aspect ?? 0.92),
      opts.grow ?? -0.18,
      isSurface ? Math.PI * 0.5 : Math.atan2(vy, vx),
      opts.orientToVel ?? true,
      0,
      maxLife,
      isSurface ? 1.0 : 0.4, 0.0, 0.0, density,
      6, false, 0
    );
    slot.stretchFactor = opts.stretchFactor ?? 0.85;
    if (isSurface && opts.anchor) {
      slot.clingLayerId = opts.anchor.layerId;
      slot.clingLx = opts.anchor.lx + (opts.offsetLx ?? 0);
      slot.clingLy = opts.anchor.ly + (opts.offsetLy ?? 0);
      slot.clingTime = opts.clingSec;
      slot.clingVy = opts.clingVy ?? rand(68, 118);
      slot.clingWobble = rand(0, Math.PI * 2);
    }
    return slot;
  }

  /** Burst celebratory sparkles on `done` entry (organic full-body aura, NO ring particles). */
  burstDoneSparkles(count = 24) {
    const [ax0, ay0, rx, ry] = this.config.doneAura;
    const off = this._getBodyOffset();
    const ax = ax0 + off.dx;
    const ay = ay0 + off.dy;
    const isQuasar = this.theme === "quasar";
    const actualCount = isQuasar ? Math.max(14, Math.round(count * 0.85)) : count;
    const pt = this._auraOut;
    for (let i = 0; i < actualCount; i++) {
      const isDeep = Math.random() < (isQuasar ? 0.55 : 0.35);
      const r = isQuasar ? (isDeep ? 0.06 : 0.10) : (isDeep ? 0.94 : 0.20);
      const g = isQuasar ? (isDeep ? 0.44 : 0.72) : 1.0;
      const b = isQuasar ? (isDeep ? 0.98 : 1.0) : (isDeep ? 0.96 : 0.54);
      randOrganicAuraInto(ax, ay, rx, ry, this.canvasWidth, this.canvasHeight, pt);
      const sz = rand(32, 68);
      const outVx = (pt[0] - ax) * 0.08 + rand(-36, 36);
      this._allocSlot(
        pt[0], pt[1], outVx, rand(-150, -45), 16, 0.96, sz, sz, 0.30,
        rand(0, Math.PI * 0.5), false, rand(-1.3, 1.3), rand(0.75, 1.55),
        r, g, b, rand(0.88, 1.0), 2, !isQuasar, rand(6, 12)
      );
    }
  }

  /** Gentle warm sparkles when head-patted or high happiness. */
  spawnHappySparkle(cx = 876, cy = 175, count = 4) {
    const isQuasar = this.theme === "quasar";
    for (let i = 0; i < count; i++) {
      const warmMint = Math.random() < 0.5;
      const r = isQuasar ? (warmMint ? 0.08 : 0.12) : (warmMint ? 0.35 : 0.45);
      const g = isQuasar ? (warmMint ? 0.50 : 0.76) : (warmMint ? 1.0 : 0.94);
      const b = isQuasar ? (warmMint ? 0.98 : 1.0) : (warmMint ? 0.78 : 1.0);
      const sz = rand(24, 44);
      this._allocSlot(
        cx + rand(-180, 180), cy + rand(-70, 50), rand(-28, 28), rand(-110, -42),
        -8, 0.97, sz, sz, 0.22, rand(0, Math.PI * 0.5), false, rand(-1.1, 1.1),
        rand(0.75, 1.25), r, g, b, 0.94, 2, !isQuasar, 9.0
      );
    }
  }

  /** Subtle attentive sparkles when Antigravity awaits user choice / approval. */
  burstWaitingPrompt(count = 8) {
    const [cx0, cy0] = this.config.happySparkleAnchor || [876, 175];
    const off = this._getBodyOffset();
    const cx = cx0 + off.dx;
    const cy = cy0 + off.dy;
    const isQuasar = this.theme === "quasar";
    for (let i = 0; i < count; i++) {
      const isAlt = Math.random() < 0.45;
      const r = isQuasar ? (isAlt ? 0.06 : 0.14) : 1.0;
      const g = isQuasar ? (isAlt ? 0.46 : 0.76) : (isAlt ? 0.98 : 0.90);
      const b = isQuasar ? (isAlt ? 0.98 : 1.0) : (isAlt ? 0.88 : 0.42);
      const sz = rand(22, 40);
      this._allocSlot(
        cx + rand(-220, 220), cy + rand(-65, 95), rand(-26, 26), rand(-88, -32),
        -6, 0.97, sz, sz, 0.18, rand(0, Math.PI * 0.5), false, rand(-1.0, 1.0),
        rand(0.75, 1.35), r, g, b, 0.92, 2, !isQuasar, 7.5
      );
    }
  }

  /** Instant burst of error crackling arcs, tiny sparks & smoke on `error` entry. */
  burstErrorFault() {
    const vents = this._faultVents;
    const isQuasar = this.theme === "quasar";
    const sparkCount = isQuasar ? 20 : 18;
    for (let i = 0; i < sparkCount; i++) {
      const pt = this._resolveVentPoint(vents[i % vents.length]);
      if (pt) this._spawnSpark(pt.x, pt.y, 3, 1.0);
    }
    const smokeCount = isQuasar ? 6 : 8;
    for (let i = 0; i < smokeCount; i++) {
      const pt = this._resolveVentPoint(vents[i % vents.length]);
      if (pt) this._spawnSmoke(pt.x, pt.y, 3, 1.0);
    }
    const m0 = this._mouthVentsTagged?.[0];
    const mPt = m0 ? this._resolveVentPoint(m0) : null;
    if (mPt) this._spawnMouthSmoke(mPt.x, mPt.y);
  }

  /**
   * Dramatic non-explosive Power Core complete shutdown climax:
   * radial high-voltage cyan-white arc discharge + dual EMP surge rings from chest core +
   * simultaneous pressurized dark smoke & high-pressure steam blowout from every active body vent.
   */
  spawnCoreShutdownBurst(x, y) {
    const isQuasar = this.theme === "quasar";
    // Dual crisp cyan-white EMP overload rings radiating from the chest power core
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 86, 86, 2.45, 0, false, 0, 0.34,
      0.32, 0.90, 1.0, 0.98, 7, !isQuasar, 0
    );
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 48, 48, 3.05, 0, false, 0, 0.24,
      0.92, 0.98, 1.0, 0.98, 7, !isQuasar, 0
    );
    // Intense radial cyan-white arc bolts bursting across the chest core
    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2 + rand(-0.22, 0.22);
      const isWhite = i % 3 === 0;
      this._allocSlot(
        x + Math.cos(ang) * rand(18, 84), y + Math.sin(ang) * rand(18, 78),
        Math.cos(ang) * rand(28, 76), Math.sin(ang) * rand(28, 76),
        0, 0.92, rand(56, 118), rand(22, 38), 0.14, ang, false, rand(-2.2, 2.2),
        rand(0.18, 0.38),
        isWhite ? 0.90 : 0.26, isWhite ? 0.97 : 0.88, 1.0,
        0.98, 1, !isQuasar, 52.0
      );
    }
    // Fountain of flying cyan/white electrical discharge sparks
    for (let i = 0; i < 28; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const spd = rand(240, 720);
      const isCyan = Math.random() < 0.68;
      this._allocSlot(
        x + rand(-28, 28), y + rand(-26, 26),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 65,
        780, 0.955, rand(18, 38), rand(3.2, 5.6), -0.34, ang, true, 0,
        rand(0.28, 0.62),
        isCyan ? 0.34 : 1.0, isCyan ? 0.92 : 0.84, isCyan ? 1.0 : 0.32,
        0.98, 4, !isQuasar, 0
      );
    }
    // Simultaneous high-pressure dark smoke & white-grey steam blowout from all live vents + core
    const vents = this._faultVents || [];
    for (let i = 0; i < vents.length; i++) {
      const pt = this._resolveVentPoint(vents[i]);
      if (!pt) continue;
      // Dark fault smoke billow
      const szD = rand(72, 124);
      this._allocSlot(
        pt.x + rand(-18, 18), pt.y + rand(-12, 12),
        (pt.x - x) * 0.24 + rand(-42, 42), rand(-165, -88),
        -22, 0.982, szD, szD, 1.18, rand(0, Math.PI * 2), false, rand(-0.7, 0.7),
        rand(1.25, 2.05), 0.12, 0.14, 0.17, 0.64, 0, false, 0
      );
      // High-pressure coolant steam jet
      const szS = rand(54, 96);
      this._allocSlot(
        pt.x + rand(-14, 14), pt.y + rand(-10, 10),
        (pt.x - x) * 0.32 + rand(-36, 36), rand(-145, -72),
        -16, 0.984, szS, szS, 1.08, rand(0, Math.PI * 2), false, rand(-0.6, 0.6),
        rand(0.95, 1.65), 0.78, 0.84, 0.90, 0.44, 0, false, 0
      );
      this._spawnSpark(pt.x, pt.y, 3, 1.0);
    }
  }

  /**
   * Punchy mechanical touchdown VFX anchored strictly at intact left/right foot contact points
   * (flattened shockwave ring + layered outward dust/steam plumes + subtle heel-skid sparks;
   * adapts automatically to 1-leg or 0-leg severance).
   */
  burstLandingDust(footContact, inwardDir = -1, strength = 1.0) {
    if (!footContact || !Number.isFinite(footContact.y)) return;
    const hasLeft =
      footContact.leftIntact !== undefined
        ? Boolean(footContact.leftIntact)
        : Number.isFinite(footContact.leftX);
    const hasRight =
      footContact.rightIntact !== undefined
        ? Boolean(footContact.rightIntact)
        : Number.isFinite(footContact.rightX);
    if (!hasLeft && !hasRight) return;

    const fyDefault = footContact.y;
    const leftX = Number.isFinite(footContact.leftX) ? footContact.leftX : this.canvasWidth * 0.72;
    const leftY = Number.isFinite(footContact.leftY) ? footContact.leftY : fyDefault;
    const rightX = Number.isFinite(footContact.rightX) ? footContact.rightX : this.canvasWidth * 0.28;
    const rightY = Number.isFinite(footContact.rightY) ? footContact.rightY : fyDefault;
    const singleLeg = hasLeft !== hasRight;
    const s = Math.max(0.45, Math.min(1.4, Number(strength) || 1.0));
    const isQuasar = this.theme === "quasar";
    const r = isQuasar ? 0.64 : 0.80;
    const g = isQuasar ? 0.72 : 0.88;
    const b = isQuasar ? 0.84 : 0.96;
    const baseAlpha = (isQuasar ? 0.56 : 0.52) * s;

    // Emit punchy impact wave, outward billowing dust plumes, and crisp heel-skid sparks ONLY at intact foot(s)
    for (let footIdx = 0; footIdx < 2; footIdx++) {
      if (footIdx === 0 && !hasRight) continue;
      if (footIdx === 1 && !hasLeft) continue;
      const fx = footIdx === 0 ? rightX : leftX;
      const fy = footIdx === 0 ? rightY : leftY;
      const outDir = footIdx === 0 ? -1 : 1;

      // 1) Flattened ground-contact shockwave pressure ring right under the boot
      this._allocSlot(
        fx,
        fy - 6,
        inwardDir * 32 * s,
        -4,
        0,
        0.92,
        148 * s,
        46 * s,
        1.15,
        0,
        false,
        0,
        0.24,
        isQuasar ? 0.36 : 0.72,
        isQuasar ? 0.72 : 0.92,
        1.0,
        Math.min(0.76, 0.58 * s),
        7,
        !isQuasar,
        0
      );

      // 2) Layered horizontal skid dust + rising impact billow (5 puffs per intact boot)
      for (let j = 0; j < 5; j++) {
        // On a 1-legged landing, send 3 plumes outward and 2 smaller plumes inward around that single boot
        const dirSign = singleLeg && j >= 3 ? -outDir : outDir;
        const spreadScale = singleLeg && j >= 3 ? 0.58 : 1.0;
        const isBillow = j >= 3;
        const sx = fx + dirSign * rand(6, 56 * spreadScale) + rand(-14, 14);
        const sy = fy - rand(4, isBillow ? 30 : 18);
        const sz = rand(isBillow ? 62 : 54, isBillow ? 108 : 96) * s * (singleLeg && j >= 3 ? 0.85 : 1.0);
        const vx = dirSign * rand(135, 310 * spreadScale) * s + inwardDir * rand(45, 115) * s;
        const vy = -rand(isBillow ? 34 : 12, isBillow ? 86 : 40) * s;
        this._allocSlot(
          sx,
          sy,
          vx,
          vy,
          -14,
          0.91,
          sz * (isBillow ? 1.32 : 1.78),
          sz * (isBillow ? 0.82 : 0.56),
          1.45,
          rand(-0.22, 0.22),
          false,
          dirSign * rand(0.35, 1.05),
          rand(0.40, 0.66),
          r,
          g,
          b,
          Math.min(0.78, baseAlpha * (j === 0 ? 1.05 : isBillow ? 0.78 : 0.92)),
          0,
          false,
          0
        );
      }

      // 3) Crisp steel-on-floor heel-skid sparks kicking out along the landing skid vector
      for (let k = 0; k < 3; k++) {
        const sparkDir = singleLeg && k === 2 ? -outDir : outDir;
        const ang = sparkDir > 0 ? rand(-0.62, -0.14) : Math.PI + rand(0.14, 0.62);
        const spd = rand(210, 410) * s;
        this._allocSlot(
          fx + sparkDir * rand(6, 26),
          fy - rand(4, 16),
          Math.cos(ang) * spd + inwardDir * 55 * s,
          Math.sin(ang) * spd - 35,
          980,
          0.955,
          rand(18, 30) * s,
          rand(3.4, 5.2) * s,
          -0.38,
          ang,
          true,
          0,
          rand(0.20, 0.38),
          isQuasar ? 0.26 : 1.0,
          isQuasar ? 0.76 : rand(0.74, 0.92),
          isQuasar ? 1.0 : rand(0.42, 0.72),
          0.94,
          4,
          !isQuasar,
          0
        );
      }
    }
  }

  /**
   * Bottom-edge upward impact draft & pressure wisps when landing in cropped views (Upper Body / Face Focus)
   * where feet sit below the viewport edge, giving immediate tactile landing weight in all camera presets.
   */
  burstUpperLandingImpact(floorY, inwardDir = -1, strength = 1.0) {
    if (!Number.isFinite(floorY)) return;
    const s = Math.max(0.45, Math.min(1.4, Number(strength) || 1.0));
    const isQuasar = this.theme === "quasar";
    const cx = this.canvasWidth * 0.5;
    const fy = floorY + 12;
    const r = isQuasar ? 0.64 : 0.80;
    const g = isQuasar ? 0.72 : 0.88;
    const b = isQuasar ? 0.84 : 0.96;
    const baseAlpha = (isQuasar ? 0.48 : 0.44) * s;

    // Wide rising shock-draft dust plumes sweeping outward along the bottom frame edge
    for (let side = -1; side <= 1; side += 2) {
      for (let j = 0; j < 4; j++) {
        const sx = cx + side * rand(40, 290);
        const sy = fy - rand(4, 24);
        const sz = rand(60, 114) * s;
        const vx = side * rand(110, 270) * s + inwardDir * rand(35, 95) * s;
        const vy = -rand(65, 165) * s;
        this._allocSlot(
          sx,
          sy,
          vx,
          vy,
          -20,
          0.92,
          sz * 1.48,
          sz * 0.64,
          1.35,
          rand(-0.24, 0.24),
          false,
          side * rand(0.3, 0.9),
          rand(0.40, 0.64),
          r,
          g,
          b,
          Math.min(0.72, baseAlpha * (j === 0 ? 1.0 : 0.82)),
          0,
          false,
          0
        );
      }
    }

    // Brief rising sparks catching the landing draft near the lower edge
    for (let k = 0; k < 5; k++) {
      const side = k % 2 === 0 ? -1 : 1;
      const sx = cx + side * rand(70, 260);
      const vx = side * rand(90, 220) * s + inwardDir * 45 * s;
      const vy = -rand(160, 320) * s;
      const ang = Math.atan2(vy, vx);
      this._allocSlot(
        sx,
        fy - rand(6, 22),
        vx,
        vy,
        520,
        0.955,
        rand(16, 28) * s,
        rand(3.0, 4.8) * s,
        -0.35,
        ang,
        true,
        0,
        rand(0.24, 0.42),
        isQuasar ? 0.28 : 1.0,
        isQuasar ? 0.78 : rand(0.76, 0.94),
        isQuasar ? 1.0 : rand(0.45, 0.75),
        0.90,
        4,
        !isQuasar,
        0
      );
    }
  }

  /** Weapon-specific strike visuals (hammer shockwave, laser cutting beam, railgun tracer, shock bolt). */
  spawnWeaponCue(x, y, opts = {}) {
    const {
      tool = "hammer",
      guarded = false,
      didBreach = false,
      dirX = 1,
    } = opts;
    const isQuasar = this.theme === "quasar";

    if (tool === "hammer") {
      // Crisp expanding kinetic shockwave ring + heavy impact flash
      const r0 = guarded ? 56 : didBreach ? 74 : 62;
      this._allocSlot(
        x, y, 0, 0, 0, 0.99, r0, r0, 1.45, 0, false, 0, 0.20,
        guarded ? 0.56 : 1.0, guarded ? 0.86 : 0.90, guarded ? 1.0 : 0.78,
        0.90, 7, !isQuasar, 0
      );
      if (guarded) {
        // Secondary crisp metallic deflection flash ring
        this._allocSlot(
          x, y, 0, 0, 0, 0.99, 34, 34, 1.95, 0, false, 0, 0.16,
          0.92, 0.98, 1.0, 0.95, 7, !isQuasar, 0
        );
      }
      return;
    }

    if (tool === "railgun") {
      // High-velocity electromagnetic penetrator beam streaking diagonally into target + shock ring
      const originX = x + (dirX >= 0 ? -520 : 520);
      const originY = y - 160;
      const mx = (originX + x) * 0.5;
      const my = (originY + y) * 0.5;
      const len = Math.hypot(x - originX, y - originY) * 0.52;
      const ang = Math.atan2(y - originY, x - originX);
      // Outer cyan-cobalt wake
      this._allocSlot(
        mx, my, 0, 0, 0, 0.99, len, guarded ? 16 : 22, -0.35, ang, false, 0, 0.22,
        isQuasar ? 0.08 : 0.24, isQuasar ? 0.52 : 0.88, 1.0, 0.92, 3, !isQuasar, 0
      );
      // Bright white-hot core line
      this._allocSlot(
        mx, my, 0, 0, 0, 0.99, len, 7.5, -0.45, ang, false, 0, 0.15,
        1.0, 0.98, 0.92, 0.98, 3, !isQuasar, 0
      );
      // Concussive entry shock ring
      this._allocSlot(
        x, y, 0, 0, 0, 0.99, 46, 46, 1.85, 0, false, 0, 0.22,
        0.46, 0.92, 1.0, 0.92, 7, !isQuasar, 0
      );
      return;
    }

    if (tool === "laser") {
      // Focused thermal cutting beam from upper off-side emitter to exact contact pixel
      const originX = x + (x >= this.canvasWidth * 0.5 ? 460 : -460);
      const originY = y - 240;
      const mx = (originX + x) * 0.5;
      const my = (originY + y) * 0.5;
      const len = Math.hypot(x - originX, y - originY) * 0.51;
      const ang = Math.atan2(y - originY, x - originX);
      this._allocSlot(
        mx, my, 0, 0, 0, 0.99, len, 11.0, -0.30, ang, false, 0, 0.10,
        1.0, 0.36, 0.08, 0.88, 3, !isQuasar, 0
      );
      this._allocSlot(
        mx, my, 0, 0, 0, 0.99, len, 4.2, -0.35, ang, false, 0, 0.08,
        1.0, 0.94, 0.72, 0.96, 3, !isQuasar, 0
      );
      // Hot cutting focal flare
      this._allocSlot(
        x, y, 0, 0, 0, 0.99, 26, 26, 0.20, 0, false, 0, 0.11,
        1.0, 0.76, 0.28, 0.94, 7, !isQuasar, 0
      );
      return;
    }

    if (tool === "shock") {
      // High-voltage arc discharge bolt jumping into target
      const originX = x + (x >= this.canvasWidth * 0.5 ? 260 : -260);
      const originY = y - 130;
      const mx = (originX + x) * 0.5;
      const my = (originY + y) * 0.5;
      const len = Math.hypot(x - originX, y - originY) * 0.54;
      const ang = Math.atan2(y - originY, x - originX);
      this._allocSlot(
        mx, my, 0, 0, 0, 0.99, len, 36, 0.08, ang, false, 0, 0.16,
        0.26, 0.88, 1.0, 0.98, 1, !isQuasar, 48.0
      );
      return;
    }

    if (tool === "flamethrower") {
      // Sweeping pressurized flamethrower cone streaming from off-side nozzle to target
      const originX = x + (x >= this.canvasWidth * 0.5 ? 430 : -430);
      const originY = y + 90;
      const dx = x - originX;
      const dy = y - originY;
      for (let i = 0; i < 6; i++) {
        const u = 0.25 + (i / 6) * 0.78;
        const px = originX + dx * u + rand(-18, 18);
        const py = originY + dy * u + rand(-18, 18);
        const isCore = u < 0.58;
        const sz = (22 + u * 44) * rand(0.85, 1.2);
        this._allocSlot(
          px, py, dx * 0.9 + rand(-40, 40), dy * 0.9 - rand(25, 95),
          -45, 0.96, sz, sz * 1.15, 0.35, rand(0, Math.PI * 2), false, rand(-1.5, 1.5),
          rand(0.16, 0.34),
          1.0, isCore ? rand(0.76, 0.94) : rand(0.30, 0.56), isCore ? rand(0.22, 0.44) : 0.05,
          0.90, 0, !isQuasar, 24.0
        );
      }
    }
  }

  /** Dramatic metallic shear burst + cohesive hydraulic spray ribbons when a limb/part is severed. */
  spawnSeveranceBurst(x, y, dirX = 1, anchor = null) {
    const isQuasar = this.theme === "quasar";
    // Expanding shear flash ring
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 66, 66, 1.85, 0, false, 0, 0.24,
      1.0, 0.76, 0.34, 0.96, 7, !isQuasar, 0
    );
    // Fountain of hot welding sparks
    for (let i = 0; i < 26; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const spd = rand(220, 680);
      this._allocSlot(
        x + rand(-22, 22), y + rand(-22, 22),
        Math.cos(ang) * spd + dirX * 140, Math.sin(ang) * spd - 90,
        840, 0.96, rand(18, 36), rand(3.2, 5.5), -0.35, ang, true, 0,
        rand(0.26, 0.56), 1.0, rand(0.54, 0.88), 0.16, 0.98, 4, !isQuasar, 0
      );
    }
    // Spinning sheared steel joint shards
    for (let i = 0; i < 12; i++) {
      const ang = rand(-Math.PI * 0.95, 0.25);
      const spd = rand(200, 520);
      const shade = rand(0.42, 0.68);
      this._allocSlot(
        x + rand(-24, 24), y + rand(-24, 24),
        Math.cos(ang) * spd + dirX * 90, Math.sin(ang) * spd - 110,
        1280, 0.985, rand(12, 26), rand(8, 18), -0.04, rand(0, Math.PI * 2), false, rand(-13, 13),
        rand(0.55, 1.05), shade * 0.92, shade * 0.97, shade * 1.06, 0.96, 5, false, 0
      );
    }
    // 2 cohesive hydraulic spray jets (fusing into stretched ribbons in the metaball pass) + socket runoff
    const baseDir = dirX >= 0 ? -0.45 : -Math.PI + 0.45;
    for (let j = 0; j < 2; j++) {
      const jetAng = baseDir + (j === 0 ? -0.22 : 0.26) + rand(-0.10, 0.10);
      for (let k = 0; k < 5; k++) {
        const u = k / 4;
        const spd = 165 + u * 235 + rand(-18, 18);
        this._spawnFluidBlob(
          x + Math.cos(jetAng) * k * 5, y + Math.sin(jetAng) * k * 5,
          Math.cos(jetAng) * spd, Math.sin(jetAng) * spd - 35,
          { radius: 22 - u * 4, maxLife: 0.78 + u * 0.35, gravity: 840, stretchFactor: 1.15 }
        );
      }
    }
    if (anchor) {
      for (let s = 0; s < 3; s++) {
        this._spawnFluidBlob(x, y, rand(-15, 15), rand(25, 55), {
          anchor,
          offsetLx: rand(-12, 12),
          offsetLy: s * 10,
          clingSec: 0.55 + s * 0.25,
          clingVy: rand(55, 95),
          radius: rand(19, 24),
          maxLife: rand(1.15, 1.75),
          stretchFactor: 0.55,
        });
      }
    }
  }

  /** Concussive sticky-bomb detonation fireball, blinding impact flash, wide shockwaves & shrapnel. */
  spawnExplosion(x, y) {
    const isQuasar = this.theme === "quasar";
    // Blinding incandescent core detonation flash + triple concussive shockwave rings
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 175, 175, 0.85, 0, false, 0, 0.14,
      1.0, 0.98, 0.90, 1.0, 0, !isQuasar, 0
    );
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 150, 150, 3.15, 0, false, 0, 0.36,
      1.0, 0.78, 0.42, 0.98, 7, !isQuasar, 0
    );
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 96, 96, 3.65, 0, false, 0, 0.26,
      1.0, 0.96, 0.86, 1.0, 7, !isQuasar, 0
    );
    // Wide fiery expanding blast core
    for (let i = 0; i < 24; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const spd = rand(75, 340);
      const isHot = i < 9;
      const sz = rand(78, 152);
      this._allocSlot(
        x + rand(-44, 44), y + rand(-44, 44),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 52,
        -50, 0.935, sz, sz, 0.72, rand(0, Math.PI * 2), false, rand(-2.0, 2.0),
        rand(0.32, 0.72),
        1.0, isHot ? rand(0.76, 0.95) : rand(0.28, 0.52), isHot ? rand(0.24, 0.48) : 0.05,
        0.97, 0, !isQuasar, 22.0
      );
    }
    // High-speed directional white-gold blast rays & shrapnel sparks
    for (let i = 0; i < 36; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const spd = rand(420, 1120);
      this._allocSlot(
        x + rand(-24, 24), y + rand(-24, 24),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 70,
        860, 0.96, rand(28, 56), rand(4.0, 7.2), -0.35, ang, true, 0,
        rand(0.26, 0.60), 1.0, rand(0.58, 0.92), 0.20, 0.98, 4, !isQuasar, 0
      );
    }
    for (let i = 0; i < 18; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const spd = rand(240, 720);
      const shade = rand(0.38, 0.64);
      this._allocSlot(
        x + rand(-36, 36), y + rand(-36, 36),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 110,
        1250, 0.985, rand(14, 28), rand(9, 20), -0.05, rand(0, Math.PI * 2), false, rand(-12, 12),
        rand(0.58, 1.15), shade * 0.92, shade * 0.97, shade * 1.05, 0.96, 5, false, 0
      );
    }
    // Wide thick rising blast smoke plume
    for (let i = 0; i < 14; i++) {
      const sz = rand(92, 168);
      this._allocSlot(
        x + rand(-68, 68), y + rand(-52, 52),
        rand(-85, 85), rand(-175, -75),
        -26, 0.985, sz, sz, 1.25, rand(0, Math.PI * 2), false, rand(-0.7, 0.7),
        rand(1.15, 2.0), 0.12, 0.13, 0.15, 0.54, 0, false, 0
      );
    }
  }

  /**
   * Distinct component-specific hit feedback on exposed internal machinery
   * (keeps internal illustration completely legible while giving crisp physical feedback):
   *  - `power_core`: high-voltage cyan arc snap + white-hot spark spray + pressurized coolant steam hiss
   *  - `fuel_tank`:  metallic clang sparks + glossy dark oil splash droplets + brief hydrocarbon mist
   *  - `generic`:    crisp internal titanium spark ping + mini arc
   */
  spawnInternalComponentHit(x, y, kind = "generic", dirX = 1, anchor = null, hasFuel = true) {
    const isQuasar = this.theme === "quasar";
    if (kind === "power_core") {
      // Crisp cyan-white core impact flash ring
      this._allocSlot(
        x, y, 0, 0, 0, 0.99, 32, 32, 1.95, 0, false, 0, 0.16,
        0.48, 0.94, 1.0, 0.92, 7, !isQuasar, 0
      );
      // 3 crisp localized high-voltage arc snaps across the engine housing
      for (let i = 0; i < 3; i++) {
        const ang = rand(-Math.PI, Math.PI);
        this._allocSlot(
          x + rand(-24, 24), y + rand(-20, 20),
          Math.cos(ang) * rand(18, 48), Math.sin(ang) * rand(18, 48),
          0, 0.92, rand(34, 68), rand(14, 24), 0.12, ang, false, rand(-2.0, 2.0),
          rand(0.10, 0.20),
          i === 0 ? 0.90 : 0.30, i === 0 ? 0.98 : 0.90, 1.0, 0.96, 1, !isQuasar, 48.0
        );
      }
      // 3 pressurized white-grey coolant steam hiss puffs venting from the struck core
      for (let i = 0; i < 3; i++) {
        const sz = rand(30, 52);
        this._allocSlot(
          x + rand(-16, 16), y + rand(-12, 12),
          dirX * rand(35, 95) + rand(-35, 35), rand(-135, -68),
          -18, 0.978, sz, sz * rand(0.88, 1.12), 1.05, rand(0, Math.PI * 2), false, rand(-0.8, 0.8),
          rand(0.55, 0.95), 0.82, 0.88, 0.94, 0.44, 0, false, 0
        );
      }
      return;
    }

    if (kind === "fuel_tank") {
      // Crisp metallic tank-ping shock ring + pressurized hydrocarbon vapor puff
      this._allocSlot(
        x, y, 0, 0, 0, 0.99, 28, 28, 1.75, 0, false, 0, 0.14,
        1.0, 0.82, 0.48, 0.86, 7, !isQuasar, 0
      );
      // Cohesive pressurized oil surge pouring directly down the punctured tank casing (no floating bullet-hell dots!)
      if (hasFuel) {
        for (let i = 0; i < 4; i++) {
          this._spawnFluidBlob(x + rand(-8, 8), y + i * 5, rand(-18, 18), rand(35, 78), {
            anchor,
            offsetLx: rand(-10, 10),
            offsetLy: i * 6,
            clingSec: rand(0.65, 1.25),
            clingVy: rand(78, 132),
            radius: rand(19, 26),
            maxLife: rand(1.15, 1.75),
            stretchFactor: 0.65,
            density: 0.94,
          });
        }
        // Subtle dark hydrocarbon mist right at the impact puncture
        for (let i = 0; i < 2; i++) {
          const sz = rand(28, 46);
          this._allocSlot(
            x + rand(-14, 14), y + rand(-10, 10),
            dirX * rand(22, 65) + rand(-24, 24), rand(-68, -24),
            -8, 0.97, sz, sz, 0.85, rand(0, Math.PI * 2), false, rand(-0.8, 0.8),
            rand(0.45, 0.78), 0.14, 0.13, 0.12, 0.38, 0, false, 0
          );
        }
      }
      return;
    }

    // Generic exposed internal machinery: crisp metallic ping ring + micro-arc
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 26, 26, 1.70, 0, false, 0, 0.13,
      0.72, 0.90, 1.0, 0.84, 7, !isQuasar, 0
    );
    const ang = rand(-Math.PI, Math.PI);
    this._allocSlot(
      x + rand(-16, 16), y + rand(-16, 16),
      Math.cos(ang) * 24, Math.sin(ang) * 24,
      0, 0.92, rand(26, 48), rand(11, 18), 0.10, ang, false, rand(-1.6, 1.6),
      rand(0.08, 0.16), 0.36, 0.90, 1.0, 0.92, 1, !isQuasar, 44.0
    );
  }

  /** Heavy cohesive pressurized oil blowout dumping remaining fuel on complete tank rupture (no radial dot-rays!). */
  spawnOilRupture(x, y, anchor = null, remainingFuel = 1.0) {
    const isQuasar = this.theme === "quasar";
    const scale = Math.max(0.60, Math.min(1.35, 0.68 + remainingFuel * 0.68));
    // Pressurized tank-burst shock ring
    this._allocSlot(
      x, y, 0, 0, 0, 0.99, 52 * scale, 52 * scale, 1.85, 0, false, 0, 0.22,
      0.42, 0.34, 0.26, 0.72, 7, false, 0
    );
    // 3 densely-packed cohesive curving oil gush streams (tight velocity bands so blobs stay fused into glossy ribbons!)
    const streamDirs = [
      { vx: -135, vy: -85 },
      { vx: 15,   vy: -120 },
      { vx: 145,  vy: -78 },
    ];
    const blobsPerStream = remainingFuel > 0.35 ? 8 : 5;
    for (let s = 0; s < streamDirs.length; s++) {
      const sd = streamDirs[s];
      for (let k = 0; k < blobsPerStream; k++) {
        const u = k / Math.max(1, blobsPerStream - 1);
        // Tightly clustered velocities keep the metaball stream continuous instead of breaking into separate pills
        const spdMul = (0.58 + u * 0.56) * scale;
        this._spawnFluidBlob(
          x + rand(-10, 10) + sd.vx * u * 0.06,
          y + rand(-6, 6) + sd.vy * u * 0.04,
          sd.vx * spdMul + rand(-18, 18),
          sd.vy * spdMul + rand(-16, 22),
          {
            radius: (29 - u * 6) * Math.min(1.15, scale),
            maxLife: 1.05 + u * 0.42,
            gravity: 960,
            stretchFactor: 0.95,
            density: 0.98,
          }
        );
      }
    }
    // Heavy viscous cascade flooding down the abdomen armor
    const cascadeCount = remainingFuel > 0.35 ? 16 : 10;
    for (let s = 0; s < cascadeCount; s++) {
      this._spawnFluidBlob(x + rand(-46, 46), y + rand(-12, 24), rand(-28, 28), rand(48, 96), {
        anchor,
        offsetLx: rand(-44, 44),
        offsetLy: rand(-10, 26),
        clingSec: rand(0.95, 1.95),
        clingVy: rand(95, 172),
        radius: rand(25, 34),
        maxLife: rand(1.55, 2.35),
        stretchFactor: 0.65,
        density: 0.98,
      });
    }
    // Brief pressurized dark hydrocarbon mist puffs + metallic sparks
    for (let i = 0; i < 6; i++) {
      const sz = rand(48, 86);
      this._allocSlot(
        x + rand(-30, 30), y + rand(-20, 20),
        rand(-95, 95), rand(-130, -40),
        -12, 0.97, sz, sz, 1.05, rand(0, Math.PI * 2), false, rand(-0.9, 0.9),
        rand(0.75, 1.35), 0.14, 0.13, 0.12, 0.44, 0, false, 0
      );
    }
    if (!isQuasar) {
      for (let i = 0; i < 8; i++) {
        const ang = rand(-Math.PI, Math.PI);
        const spd = rand(180, 420);
        this._allocSlot(
          x + rand(-18, 18), y + rand(-18, 18),
          Math.cos(ang) * spd, Math.sin(ang) * spd - 40,
          720, 0.96, rand(14, 24), rand(2.8, 4.4), -0.35, ang, true, 0,
          rand(0.20, 0.42), 1.0, rand(0.58, 0.84), 0.22, 0.92, 4, true, 0
        );
      }
    }
  }

  /** Cohesive pressurized oil trickle + armor-clinging wet rivulet for the breached belly fuel tank. */
  spawnFuelLeak(x, y, intensity = 1.0, ruptured = false, anchor = null) {
    const t = this._fluidTime;
    // 1) Armor-clinging rivulet pooling at breach and trickling down the abdomen before dripping off
    this._spawnFluidBlob(x + rand(-10, 10), y + rand(-4, 6), rand(-14, 14), rand(30, 55), {
      anchor,
      offsetLx: Math.sin(t * 2.1) * 10 + rand(-5, 5),
      offsetLy: rand(-3, 5),
      clingSec: ruptured ? rand(0.65, 1.15) : rand(0.80, 1.40),
      clingVy: ruptured ? rand(92, 138) : rand(66, 108),
      radius: ruptured ? rand(22, 28) : rand(19, 25),
      maxLife: ruptured ? rand(1.30, 1.85) : rand(1.35, 1.95),
      stretchFactor: 0.65,
      density: 0.94,
    });

    // 2) Coherent curving pressurized jet stream (slowly swaying nozzle angle so blobs fuse into a stream!)
    const sway = Math.sin(t * 3.4) * 32 + Math.cos(t * 1.9) * 18;
    const jetVx = sway + rand(-14, 14);
    const jetVy = ruptured ? rand(-26, 20) : rand(12, 48);
    this._spawnFluidBlob(x + rand(-6, 6), y + rand(-4, 4), jetVx, jetVy, {
      radius: ruptured ? rand(21, 27) : rand(17, 23),
      maxLife: ruptured ? rand(0.95, 1.35) : rand(0.85, 1.20),
      gravity: 780,
      stretchFactor: 1.10,
      density: 0.92,
    });

    // Secondary opposing jet arc when tank is ruptured or heavily damaged
    if (ruptured || intensity > 1.2) {
      this._spawnFluidBlob(x + rand(-10, 10), y + rand(-4, 6), -sway * 0.85 + rand(-18, 18), rand(-10, 38), {
        radius: rand(18, 24),
        maxLife: rand(0.82, 1.22),
        gravity: 810,
        stretchFactor: 1.15,
        density: 0.88,
      });
    }
  }

  /** Vivid localized fire plume (flickering flames + rising hot embers + dark smoke) for per-part fire status. */
  spawnFirePlume(x, y, intensity = 1.0) {
    const isQuasar = this.theme === "quasar";
    const sc = Math.max(0.55, Math.min(1.6, intensity));
    // Core flickering flame tongue (warm orange-amber -> bright yellow-white inner tongue)
    const isHotCore = Math.random() < 0.42;
    const fSz = rand(24, 46) * sc;
    this._allocSlot(
      x + rand(-22, 22), y + rand(-12, 10),
      rand(-36, 36), rand(-165, -88) * sc,
      -55, 0.975, fSz * 0.78, fSz * 1.25, -0.35, rand(-0.25, 0.25), false, rand(-0.8, 0.8),
      rand(0.28, 0.56),
      1.0, isHotCore ? rand(0.74, 0.92) : rand(0.32, 0.54), isHotCore ? rand(0.18, 0.38) : 0.05,
      0.92, 0, !isQuasar, 26.0
    );
    // Rising hot fire ember fleck
    if (Math.random() < 0.72) {
      const ang = rand(-Math.PI * 0.78, -Math.PI * 0.22);
      const spd = rand(110, 260) * sc;
      this._allocSlot(
        x + rand(-20, 20), y + rand(-10, 10),
        Math.cos(ang) * spd, Math.sin(ang) * spd,
        -25, 0.975, rand(11, 20) * sc, rand(2.6, 4.4), -0.30, ang, true, 0,
        rand(0.35, 0.75), 1.0, rand(0.55, 0.84), 0.14, 0.96, 4, !isQuasar, 18.0
      );
    }
    // Dark soot smoke puff rising above the flame
    if (Math.random() < 0.48) {
      const sSz = rand(34, 58) * sc;
      this._allocSlot(
        x + rand(-18, 18), y - rand(14, 34),
        rand(-28, 28), rand(-130, -72),
        -22, 0.985, sSz, sSz, 1.05, rand(0, Math.PI * 2), false, rand(-0.6, 0.6),
        rand(0.85, 1.45), 0.12, 0.13, 0.15, 0.40, 0, false, 0
      );
    }
  }

  /** Crisp localized electrical arc & micro-sparks anchored to a specific short-circuiting part. */
  spawnPartShortCircuit(x, y, intensity = 1.0) {
    const isQuasar = this.theme === "quasar";
    const sc = Math.max(0.5, Math.min(1.5, intensity));
    const arcs = sc > 0.9 ? 2 : 1;
    for (let i = 0; i < arcs; i++) {
      const ang = rand(-Math.PI, Math.PI);
      const isCyan = Math.random() < 0.72;
      this._allocSlot(
        x + rand(-26, 26), y + rand(-24, 24),
        Math.cos(ang) * rand(12, 36), Math.sin(ang) * rand(12, 36),
        0, 0.92, rand(28, 62) * sc, rand(13, 24) * sc, 0.10, ang, false, rand(-1.8, 1.8),
        rand(0.09, 0.19),
        isCyan ? 0.28 : 1.0, isCyan ? 0.88 : 0.80, isCyan ? 1.0 : 0.22,
        0.96, 1, !isQuasar, 46.0
      );
    }
    const ang = rand(-Math.PI, Math.PI);
    const spd = rand(140, 310);
    this._allocSlot(
      x + rand(-14, 14), y + rand(-14, 14),
      Math.cos(ang) * spd, Math.sin(ang) * spd,
      680, 0.955, rand(12, 22), rand(2.6, 4.2), -0.35, ang, true, 0,
      rand(0.16, 0.30), 0.42, 0.92, 1.0, 0.94, 4, !isQuasar, 0
    );
  }

  /** High-res destruction impact burst (armor shards, directional weld sparks, electric arcs, dust). */
  spawnDamageImpact(x, y, opts = {}) {
    const {
      tool = "hammer",
      guarded = false,
      didBreach = false,
      isInternalHit = false,
      dirX = 1,
    } = opts;
    const isQuasar = this.theme === "quasar";

    if (tool === "flamethrower") {
      // Swirling flame tongues + hot embers + light soot smoke at contact point
      for (let i = 0; i < 3; i++) {
        this.spawnFirePlume(x + rand(-20, 20), y + rand(-20, 20), guarded ? 0.95 : 1.25);
      }
      return;
    }

    if (tool === "laser") {
      // Bright orange-white welding sparks + thin hot smoke
      for (let i = 0; i < 6; i++) {
        const ang = rand(-Math.PI * 0.92, Math.PI * 0.25);
        const spd = rand(210, 480);
        this._allocSlot(
          x + rand(-10, 10), y + rand(-10, 10),
          Math.cos(ang) * spd + dirX * 90, Math.sin(ang) * spd - 60,
          760, 0.955, rand(16, 30), rand(3.2, 5.2), -0.35, ang, true, 0,
          rand(0.18, 0.36), 1.0, rand(0.56, 0.86), 0.16, 0.98, 4, !isQuasar, 0
        );
      }
      if (Math.random() < 0.45) {
        const sz = rand(36, 62);
        this._allocSlot(
          x + rand(-12, 12), y + rand(-12, 12), rand(-25, 25), rand(-115, -60),
          -18, 0.985, sz, sz, 0.95, rand(0, Math.PI * 2), false, rand(-0.6, 0.6),
          rand(0.75, 1.25), 0.36, 0.38, 0.42, 0.34, 0, false, 0
        );
      }
      return;
    }

    if (tool === "shock") {
      // Crackling electric zigzag arcs + bright cyan/amber micro-sparks
      const arcCount = isInternalHit ? 9 : 6;
      for (let i = 0; i < arcCount; i++) {
        const ang = rand(-Math.PI, Math.PI);
        const isCyan = Math.random() < 0.65;
        this._allocSlot(
          x + rand(-42, 42), y + rand(-42, 42),
          Math.cos(ang) * rand(18, 55), Math.sin(ang) * rand(18, 55),
          0, 0.92, rand(42, 86), rand(18, 32), 0.12, ang, false, rand(-2.0, 2.0),
          rand(0.12, 0.26),
          isCyan ? 0.25 : 1.0, isCyan ? 0.86 : 0.78, isCyan ? 1.0 : 0.24,
          0.98, 1, !isQuasar, 45.0
        );
      }
      for (let i = 0; i < 8; i++) {
        const ang = rand(-Math.PI, Math.PI);
        const spd = rand(180, 420);
        this._allocSlot(
          x + rand(-18, 18), y + rand(-18, 18),
          Math.cos(ang) * spd, Math.sin(ang) * spd,
          620, 0.955, rand(14, 24), rand(3.0, 4.8), -0.35, ang, true, 0,
          rand(0.18, 0.34), 0.42, 0.92, 1.0, 0.95, 4, !isQuasar, 0
        );
      }
      return;
    }

    // Hammer / Railgun / Guard block: directional weld sparks + sharp metallic armor shards
    const sparkCount = guarded ? 16 : tool === "railgun" ? 20 : didBreach ? 18 : 12;
    for (let i = 0; i < sparkCount; i++) {
      const spread = tool === "railgun" ? 0.75 : 1.35;
      const baseAng = guarded ? -Math.PI * 0.5 : (dirX > 0 ? -0.35 : Math.PI + 0.35);
      const ang = baseAng + rand(-spread, spread);
      const spd = tool === "railgun" ? rand(360, 780) : rand(240, 560);
      const isHotGold = !isInternalHit || Math.random() < 0.55;
      this._allocSlot(
        x + rand(-16, 16), y + rand(-16, 16),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 45,
        820, 0.955, rand(18, 36), rand(3.2, 5.6), -0.35, ang, true, 0,
        rand(0.22, 0.46),
        isHotGold ? 1.0 : 0.34,
        isHotGold ? rand(0.58, 0.86) : 0.90,
        isHotGold ? 0.18 : 1.0,
        0.98, 4, !isQuasar, 0
      );
    }

    // Angular metallic armor shards spinning outward
    const shardCount = guarded ? 4 : didBreach ? 10 : 5;
    for (let i = 0; i < shardCount; i++) {
      const ang = rand(-Math.PI * 0.95, -Math.PI * 0.05);
      const spd = rand(180, 460);
      const sw = rand(10, 22);
      const sh = rand(7, 16);
      const shade = isQuasar ? rand(0.76, 0.92) : rand(0.46, 0.68);
      this._allocSlot(
        x + rand(-22, 22), y + rand(-18, 18),
        Math.cos(ang) * spd, Math.sin(ang) * spd - 90,
        1250, 0.985, sw, sh, -0.05, rand(0, Math.PI * 2), false, rand(-11, 11),
        rand(0.45, 0.85),
        shade * 0.92, shade * 0.97, shade * 1.06, 0.96, 5, false, 0
      );
    }

    // Internal hit / breach crackling arcs & dark impact dust
    if (didBreach || isInternalHit) {
      const arcs = isInternalHit ? 5 : 3;
      for (let i = 0; i < arcs; i++) {
        const ang = rand(-Math.PI, Math.PI);
        this._allocSlot(
          x + rand(-24, 24), y + rand(-24, 24),
          Math.cos(ang) * 24, Math.sin(ang) * 24,
          0, 0.92, rand(34, 68), rand(14, 26), 0.12, ang, false, rand(-1.5, 1.5),
          rand(0.10, 0.22), 0.38, 0.90, 1.0, 0.96, 1, !isQuasar, 45.0
        );
      }
      for (let i = 0; i < 3; i++) {
        const sz = rand(46, 78);
        this._allocSlot(
          x + rand(-20, 20), y + rand(-16, 16), rand(-45, 45), rand(-120, -55),
          -15, 0.985, sz, sz, 1.0, rand(0, Math.PI * 2), false, rand(-0.6, 0.6),
          rand(0.85, 1.4), 0.24, 0.26, 0.30, 0.42, 0, false, 0
        );
      }
    }
  }

  /** Continuous subtle spark, smoke wisp, or unified metaball hydraulic oil drip anchored to a breach/socket. */
  spawnBreachLeak(x, y, kind = "spark", intensity = 1.0, anchor = null) {
    const isQuasar = this.theme === "quasar";
    if (kind === "oil") {
      // Unified glossy cel-shaded hydraulic bead: clings & creeps down the plate before pinching off into freefall
      const sc = Math.max(0.7, Math.min(1.25, intensity));
      this._spawnFluidBlob(x + rand(-6, 6), y + rand(-3, 5), rand(-12, 12), rand(22, 46), {
        anchor,
        offsetLx: rand(-5, 5),
        offsetLy: rand(-2, 4),
        clingSec: rand(0.55, 1.05),
        clingVy: rand(52, 90),
        radius: rand(16.5, 22.0) * sc,
        maxLife: rand(1.15, 1.75),
        stretchFactor: 0.75,
        density: 0.92,
      });
      // Trailing neck blob merges with lead bead at the puncture for natural viscous pinch-off
      this._spawnFluidBlob(x + rand(-4, 4), y - 2, rand(-8, 8), rand(14, 28), {
        anchor,
        offsetLx: rand(-3, 3),
        offsetLy: -3,
        clingSec: rand(0.32, 0.62),
        clingVy: rand(34, 62),
        radius: rand(13.5, 17.5) * sc,
        maxLife: rand(0.62, 0.98),
        stretchFactor: 0.55,
        density: 0.85,
      });
      return;
    }
    if (kind === "smoke") {
      const sz = rand(30, 52) * Math.min(1.3, intensity);
      this._allocSlot(
        x + rand(-16, 16), y + rand(-10, 10),
        rand(-20, 20), rand(-95, -48),
        -16, 0.985, sz, sz * rand(0.9, 1.1), 0.95, rand(0, Math.PI * 2), false, rand(-0.5, 0.5),
        rand(0.95, 1.55), isQuasar ? 0.44 : 0.20, isQuasar ? 0.46 : 0.22, isQuasar ? 0.50 : 0.25,
        isQuasar ? 0.26 : 0.38, 0, false, 0
      );
      return;
    }
    // Crackling breach spark
    this._spawnSpark(x, y, 2, Math.min(1.0, 0.72 * intensity));
  }

  /** Clean diagnostic shimmer burst when repairing all damage. */
  burstRepairShimmer() {
    const [ax, ay, rx, ry] = this.config.doneAura;
    const isQuasar = this.theme === "quasar";
    const pt = this._auraOut;
    for (let i = 0; i < 18; i++) {
      randOrganicAuraInto(ax, ay, rx * 0.82, ry * 0.82, this.canvasWidth, this.canvasHeight, pt);
      const sz = rand(24, 48);
      this._allocSlot(
        pt[0], pt[1], rand(-18, 18), rand(-130, -55),
        -12, 0.97, sz, sz, 0.22, rand(0, Math.PI * 0.5), false, rand(-1.0, 1.0),
        rand(0.60, 1.15),
        isQuasar ? 0.14 : 0.52, isQuasar ? 0.52 : 0.86, 1.0,
        0.92, 2, !isQuasar, 8.5
      );
    }
  }

  _spawnSmoke(x, y, tier, intensityScale = 1.0) {
    const isError = tier >= 3;
    const isMed = tier === 2;
    const isQuasar = this.theme === "quasar";
    const vis = 0.55 + 0.45 * intensityScale;
    const shade = isQuasar
      ? isError ? rand(0.34, 0.48) : isMed ? rand(0.68, 0.80) : rand(0.76, 0.88)
      : isError ? rand(0.11, 0.24) : isMed ? rand(0.76, 0.90) : rand(0.84, 0.95);
    const sz = (
      isQuasar
        ? isError ? rand(70, 114) : isMed ? rand(56, 92) : rand(44, 72)
        : isError ? rand(84, 140) : isMed ? rand(64, 108) : rand(50, 84)
    ) * vis;
    const alpha = (
      isQuasar
        ? isError ? rand(0.28, 0.42) : isMed ? rand(0.22, 0.34) : rand(0.16, 0.26)
        : isError ? rand(0.56, 0.76) : isMed ? rand(0.44, 0.62) : rand(0.36, 0.50)
    ) * vis;
    this._allocSlot(
      x + rand(-42, 42), y + rand(-18, 14), rand(-34, 34),
      isError ? rand(-155, -88) : isMed ? rand(-128, -72) : rand(-105, -58),
      -20, 0.985, sz, sz * rand(0.88, 1.15),
      isError ? 1.12 : isMed ? 1.02 : 0.92,
      rand(0, Math.PI * 2), false, rand(-0.62, 0.62),
      isError ? rand(1.3, 2.1) : isMed ? rand(1.1, 1.75) : rand(0.95, 1.45),
      shade * (isQuasar ? (isError ? 0.95 : 0.92) : 1.0),
      shade * (isQuasar ? (isError ? 0.98 : 0.97) : isError ? 0.98 : 1.01),
      shade * (isQuasar ? 1.06 : isError ? 1.02 : 1.05),
      alpha, 0, false, 0
    );
  }

  /** Much lower-density dark smoke wisp seeping gently from the mouth during `error`. */
  _spawnMouthSmoke(x, y) {
    const isQuasar = this.theme === "quasar";
    const shade = isQuasar ? rand(0.30, 0.44) : rand(0.10, 0.22);
    const sz = rand(34, 58);
    this._allocSlot(
      x + rand(-36, 36), y + rand(-8, 10), rand(-22, 22), rand(-78, -42),
      -14, 0.986, sz, sz * rand(0.85, 1.12), 0.95, rand(0, Math.PI * 2),
      false, rand(-0.5, 0.5), rand(1.1, 1.8),
      shade, shade * 0.98, shade * (isQuasar ? 1.06 : 1.02),
      isQuasar ? rand(0.14, 0.24) : rand(0.20, 0.34), 0, false, 0
    );
  }

  _spawnSpark(x, y, tier, intensityScale = 1.0) {
    const isError = tier >= 3;
    const vis = 0.55 + 0.45 * intensityScale;
    const isQuasar = this.theme === "quasar";
    const isArc = Math.random() < (isQuasar ? 0.58 : isError ? 0.46 : 0.42);
    const isQuasarFaultWarm = isQuasar && isError && Math.random() < 0.45;
    const isCyan = isQuasar ? !isQuasarFaultWarm : Math.random() < (isError ? 0.36 : 0.48);

    const sr = isQuasar ? (isQuasarFaultWarm ? 1.0 : 0.03) : (isCyan ? 0.38 : 1.0);
    const sg = isQuasar
      ? (isQuasarFaultWarm ? rand(0.42, 0.64) : 0.36)
      : (isCyan ? 0.90 : rand(0.54, 0.78));
    const sb = isQuasar ? (isQuasarFaultWarm ? 0.04 : 1.0) : (isCyan ? 1.0 : 0.16);

    if (isArc) {
      const ang = rand(-Math.PI, Math.PI);
      const len = (
        isQuasar
          ? isError ? rand(56, 102) : rand(42, 72)
          : isError ? rand(30, 58) : rand(20, 38)
      ) * vis;
      const thick = (
        isQuasar
          ? isError ? rand(24, 38) : rand(18, 28)
          : isError ? rand(14, 24) : rand(10, 18)
      ) * vis;
      this._allocSlot(
        x + rand(-28, 28), y + rand(-18, 18),
        Math.cos(ang) * rand(12, 42), Math.sin(ang) * rand(12, 42) - 18,
        0, 0.92, len, thick, 0.12, ang, false, rand(-1.5, 1.5),
        isQuasar
          ? isError ? rand(0.16, 0.30) : rand(0.14, 0.24)
          : isError ? rand(0.08, 0.18) : rand(0.07, 0.14),
        sr, sg, sb, (isQuasar ? 1.0 : isError ? 0.96 : 0.88) * vis,
        1, !isQuasar, isQuasar ? 34.0 : 55.0
      );
    } else {
      const ang = rand(-Math.PI * 0.95, -Math.PI * 0.05);
      const spd = isError ? rand(260, 560) : rand(170, 340);
      this._allocSlot(
        x + rand(-26, 26), y + rand(-14, 14),
        Math.cos(ang) * spd, Math.sin(ang) * spd,
        780, 0.955,
        (isQuasar ? (isError ? rand(24, 42) : rand(20, 34)) : (isError ? rand(13, 25) : rand(10, 18))) * vis,
        (isQuasar ? (isError ? rand(5.2, 8.2) : rand(4.5, 7.0)) : (isError ? rand(2.6, 4.4) : rand(2.2, 3.6))) * vis,
        -0.35, ang, true, 0,
        isQuasar
          ? isError ? rand(0.28, 0.52) : rand(0.24, 0.44)
          : isError ? rand(0.22, 0.44) : rand(0.16, 0.34),
        sr, isQuasar ? sg : isCyan ? 0.94 : rand(0.46, 0.76), sb,
        (isQuasar ? 1.0 : isError ? 0.98 : 0.88) * vis, 4, !isQuasar, 0
      );
    }
  }

  _spawnWorkingData() {
    const isQuasar = this.theme === "quasar";
    const side = Math.random() < 0.5 ? -1 : 1;
    const x = this.config.workingDataCenterX + side * rand(165, 430);
    const y = rand(120, 640);
    const isGold = !isQuasar && Math.random() < 0.68;
    const isDeep = isQuasar && Math.random() < 0.52;
    const horiz = Math.random() < 0.72;
    this._allocSlot(
      x, y, rand(-16, 16), rand(-74, -30), 0, 0.99,
      horiz ? rand(34, 78) : rand(7.5, 11.5),
      horiz ? rand(7.0, 11.5) : rand(26, 48),
      0.08, 0, false, 0, rand(0.85, 1.45),
      isGold ? 1.0 : isQuasar ? (isDeep ? 0.05 : 0.10) : 0.35,
      isGold ? 0.72 : isQuasar ? (isDeep ? 0.40 : 0.68) : 0.95,
      isGold ? 0.22 : isQuasar ? (isDeep ? 0.96 : 1.0) : 1.0,
      isQuasar ? rand(0.76, 0.94) : rand(0.64, 0.92),
      3, !isQuasar, 0
    );
  }

  /** Quasar-only: crisp electric-cobalt swirling light motes during `thinking` (high contrast on white armor). */
  _spawnQuasarThinkMote() {
    const cx = this.config.workingDataCenterX || 884;
    const ang = rand(0, Math.PI * 2);
    const rx = rand(210, 390);
    const ry = rand(95, 220);
    const x = cx + Math.cos(ang) * rx;
    const y = 320 + Math.sin(ang) * ry;
    const swirlSpd = rand(38, 72);
    const isDeep = Math.random() < 0.52;
    const sz = rand(18, 34);
    this._allocSlot(
      x, y, -Math.sin(ang) * swirlSpd, Math.cos(ang) * swirlSpd * 0.45 - 24,
      -6, 0.985, sz, sz, 0.14, rand(0, Math.PI * 0.5), false, rand(-0.9, 0.9),
      rand(1.1, 1.85),
      isDeep ? 0.06 : 0.12, isDeep ? 0.42 : 0.72, 1.0, rand(0.78, 0.94),
      2, false, 5.5
    );
  }

  /**
   * Step particle simulation & continuous emitters based on current rig state.
   * @param {number} dt
   * @param {{ state: string, overheatTier: number, overheatScale?: number, sleepy: number, happiness: number }} ctx
   */
  update(dt, ctx) {
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const {
      state,
      overheatTier = 0,
      overheatScale = 1.0,
    } = ctx || {};

    // Anatomical vent arrays (from manifest.rigConfig.vfx)
    const {
      doneAura,
      sleepWispRect,
    } = this.config;

    // Tier-specific cached vent distributions (layer-anchored so they follow slumped torso/head!):
    //   T1: head crown + side neck collar fins
    //   T2: head crown + side neck collar fins + serratus
    //   T3 (error): head crown + shoulders + side neck collar fins + serratus + hip joints (+ low-density mouth smoke)
    const tier1Vents = this._tier1Vents;
    const tier2Vents = this._tier2Vents;
    const faultVents = this._faultVents;
    const mouthVentsTagged = this._mouthVentsTagged || [];
    const bodyOff =
      state === "done" || state === "drowsy" || state === "sleeping"
        ? this._getBodyOffset()
        : this._bodyOffScratch;

    const effScale = overheatTier >= 3 ? 1.0 : Math.max(0.25, Math.min(1.0, overheatScale));
    const isQuasar = this.theme === "quasar";

    // 1. Overheat & Error Smoke / Spark emitters
    if (overheatTier >= 1) {
      const baseSmokeRate = overheatTier >= 3 ? 12.2 : overheatTier === 2 ? 6.0 : 3.6;
      const vents = overheatTier >= 3 ? faultVents : overheatTier === 2 ? tier2Vents : tier1Vents;
      this.emitAccum.smoke += safeDt * baseSmokeRate * effScale;
      while (this.emitAccum.smoke >= 1.0) {
        this.emitAccum.smoke -= 1.0;
        const vent = vents[Math.floor(Math.random() * vents.length)];
        const pt = this._resolveVentPoint(vent);
        if (pt) this._spawnSmoke(pt.x, pt.y, overheatTier, effScale);
      }
    } else {
      this.emitAccum.smoke = 0;
    }

    // Much lower-density dark smoke drifting out of the mouth during `error` (skipped if head severed)
    if (overheatTier >= 3 && state === "error" && mouthVentsTagged.length > 0) {
      this.emitAccum.mouthSmoke += safeDt * 1.65;
      while (this.emitAccum.mouthSmoke >= 1.0) {
        this.emitAccum.mouthSmoke -= 1.0;
        const vent = mouthVentsTagged[Math.floor(Math.random() * mouthVentsTagged.length)];
        const pt = this._resolveVentPoint(vent);
        if (pt) this._spawnMouthSmoke(pt.x, pt.y);
      }
    } else {
      this.emitAccum.mouthSmoke = 0;
    }

    if (overheatTier >= 2) {
      const baseSparkRate = isQuasar
        ? overheatTier >= 3 ? 18.5 : 6.8
        : overheatTier >= 3 ? 18.0 : 4.7;
      const vents = overheatTier >= 3 ? faultVents : tier2Vents;
      this.emitAccum.spark += safeDt * baseSparkRate * effScale;
      while (this.emitAccum.spark >= 1.0) {
        this.emitAccum.spark -= 1.0;
        const vent = vents[Math.floor(Math.random() * vents.length)];
        const pt = this._resolveVentPoint(vent);
        if (pt) {
          this._spawnSpark(pt.x, pt.y, overheatTier, effScale);
          if (overheatTier === 2 && Math.random() < 0.12) {
            this._spawnSpark(pt.x, pt.y, overheatTier, effScale);
          }
        }
      }
    } else {
      this.emitAccum.spark = 0;
    }

    // 1b. Quasar subtle swirling electric-blue light particles during `thinking`
    if (isQuasar && state === "thinking") {
      this.emitAccum.think += safeDt * 4.2;
      while (this.emitAccum.think >= 1.0) {
        this.emitAccum.think -= 1.0;
        this._spawnQuasarThinkMote();
      }
    } else {
      this.emitAccum.think = 0;
    }

    // 2. Working holographic data ticks
    if (state === "working") {
      this.emitAccum.data += safeDt * (isQuasar ? 9.5 : 10.5);
      while (this.emitAccum.data >= 1.0) {
        this.emitAccum.data -= 1.0;
        this._spawnWorkingData();
      }
    } else {
      this.emitAccum.data = 0;
    }

    // 3. Done celebratory sparkles (wide organic body aura following live slumped body position; no rings)
    if (state === "done") {
      this.emitAccum.sparkle += safeDt * (isQuasar ? 7.5 : 9.5);
      const pt = this._auraOut;
      while (this.emitAccum.sparkle >= 1.0) {
        this.emitAccum.sparkle -= 1.0;
        const isDeep = Math.random() < (isQuasar ? 0.55 : 0.35);
        randOrganicAuraInto(
          doneAura[0] + bodyOff.dx,
          doneAura[1] + 20 + bodyOff.dy,
          doneAura[2] + 20,
          doneAura[3] + 20,
          this.canvasWidth,
          this.canvasHeight,
          pt
        );
        const sz = rand(28, 60);
        this._allocSlot(
          pt[0], pt[1], rand(-34, 34), rand(-95, -32), 8, 0.97, sz, sz, 0.24,
          rand(0, Math.PI * 0.5), false, rand(-1.1, 1.1), rand(0.75, 1.4),
          isQuasar ? (isDeep ? 0.06 : 0.12) : (isDeep ? 0.94 : 0.20),
          isQuasar ? (isDeep ? 0.44 : 0.72) : 1.0,
          isQuasar ? 1.0 : (isDeep ? 0.96 : 0.54),
          rand(0.86, 1.0), 2, !isQuasar, 9.0
        );
      }
    } else {
      // Sparkles during head-petting are emitted on active pet strokes (`handlePet`),
      // not looped indefinitely while idle.
      this.emitAccum.sparkle = 0;
    }

    // 4. Subtle sleepy floating wisps rising above the head when drowsy (5m) or sleeping (10m+)
    if (state === "sleeping" || state === "drowsy") {
      const wispRate = state === "sleeping" ? 1.35 : 0.95;
      const wispStrength = state === "sleeping" ? 1.0 : 0.72;
      this.emitAccum.sleep += safeDt * wispRate;
      while (this.emitAccum.sleep >= 1.0) {
        this.emitAccum.sleep -= 1.0;
        const sz = rand(18, 32);
        this._allocSlot(
          rand(sleepWispRect[0], sleepWispRect[1]) + bodyOff.dx,
          rand(sleepWispRect[2], sleepWispRect[3]) + bodyOff.dy,
          rand(12, 28), rand(-56, -28), -5, 0.99, sz, sz, 0.48, 0,
          false, 0.35, rand(1.7, 2.6),
          isQuasar ? 0.16 : state === "sleeping" ? 0.46 : 0.56,
          isQuasar ? 0.54 : state === "sleeping" ? 0.74 : 0.86,
          1.0,
          (isQuasar ? 0.52 : state === "sleeping" ? 0.42 : 0.38) * wispStrength,
          0, !isQuasar, 0
        );
      }
    } else {
      this.emitAccum.sleep = 0;
    }

    // 4b. Gentle attentive beacon sparkles while waiting for user input or permission
    if (state === "waiting") {
      this.emitAccum.wait += safeDt * 2.2;
      while (this.emitAccum.wait >= 1.0) {
        this.emitAccum.wait -= 1.0;
        this.burstWaitingPrompt(1);
      }
    } else {
      this.emitAccum.wait = 0;
    }

    // 5. Integrate active particles (O(1) swap-and-pop expiry + armor-clinging fluid rivulets)
    this._fluidTime += safeDt;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += safeDt;
      if (p.life >= p.maxLife) {
        const lastIdx = this.particles.length - 1;
        if (i !== lastIdx) this.particles[i] = this.particles[lastIdx];
        this.particles.pop();
        if (this._pool.length < MAX_PARTICLES) this._pool.push(p);
        continue;
      }
      if (p.clingLayerId && p.clingTime > 0 && this._resolveLayerPoint) {
        p.clingTime -= safeDt;
        p.clingLy += p.clingVy * safeDt;
        p.clingLx += Math.sin(p.life * 5.8 + p.clingWobble) * 14.0 * safeDt;
        const pt = this._resolveLayerPoint(p.clingLayerId, p.clingLx, p.clingLy);
        if (pt) {
          if (safeDt > 1e-4) {
            p.vx = (pt.x - p.x) / safeDt;
            p.vy = (pt.y - p.y) / safeDt;
          }
          p.x = pt.x;
          p.y = pt.y;
          p.angle = Math.PI * 0.5;
          if (p.clingTime <= 0) {
            p.clingLayerId = null;
            p.vx = Math.max(-95, Math.min(95, p.vx * 0.45));
            p.vy = Math.max(48, Math.min(220, p.vy));
          }
          continue;
        }
        p.clingLayerId = null;
      }
      p.vy += p.gravity * safeDt;
      const damp = Math.exp(p.logDrag * safeDt);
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

  render(viewProj, ordnanceVisuals = null) {
    const n = this.particles.length;
    const oCount = ordnanceVisuals ? ordnanceVisuals.length : 0;
    if ((n === 0 && oCount === 0) || !this.program) {
      if (this._fluidFbo && ++this._fluidIdleFrames > 180) {
        this.disposeFluidFbo();
      }
      return;
    }

    const nonAddBuf = this.instanceData;
    const addBuf = this._addScratch;
    const fluidBuf = this._fluidScratch;
    let nonAddCount = 0;
    let addCount = 0;
    let fluidCount = 0;

    // Single pass partitioning into standard-alpha, unified metaball fluid, & additive scratch buffers
    for (let i = 0; i < n; i++) {
      const p = this.particles[i];
      const t = p.life / p.maxLife;
      const fadeIn = Math.min(1.0, t / 0.14);
      const fadeOut = 1.0 - Math.pow(Math.max(0, (t - 0.40) / 0.60), 1.6);
      const twinkle = p.twinkle ? 0.72 + 0.28 * Math.sin(p.life * p.twinkle) : 1.0;
      const alpha = p.a * fadeIn * fadeOut * twinkle;
      if (alpha <= 0.004) continue;

      const scale = Math.max(0.18, 1.0 + p.grow * t);
      if (p.shape === 6) {
        if (fluidCount >= MAX_FLUID_BLOBS) continue;
        const base = fluidCount * INSTANCE_FLOATS;
        let sx = p.sizeX * scale;
        let sy = p.sizeY * scale;
        if (!p.clingLayerId && p.stretchFactor > 0) {
          const spd = Math.hypot(p.vx, p.vy);
          const stretch = Math.min(1.35, spd / 420) * p.stretchFactor;
          sx *= 1.0 + stretch;
          sy /= 1.0 + stretch * 0.26;
        } else if (p.clingLayerId) {
          // Slightly elongated vertical teardrop rivulet while clinging to armor
          sx *= 1.22;
          sy *= 0.82;
        }
        fluidBuf[base + 0] = p.x;
        fluidBuf[base + 1] = p.y;
        fluidBuf[base + 2] = sx;
        fluidBuf[base + 3] = sy;
        fluidBuf[base + 4] = p.angle;
        fluidBuf[base + 5] = p.r;
        fluidBuf[base + 6] = p.g;
        fluidBuf[base + 7] = p.b;
        fluidBuf[base + 8] = alpha;
        fluidBuf[base + 9] = 6;
        fluidCount++;
      } else if (p.additive) {
        if (addCount >= MAX_PARTICLES) continue;
        const base = addCount * INSTANCE_FLOATS;
        addBuf[base + 0] = p.x;
        addBuf[base + 1] = p.y;
        addBuf[base + 2] = p.sizeX * scale;
        addBuf[base + 3] = p.sizeY * scale;
        addBuf[base + 4] = p.angle;
        addBuf[base + 5] = p.r;
        addBuf[base + 6] = p.g;
        addBuf[base + 7] = p.b;
        addBuf[base + 8] = alpha;
        addBuf[base + 9] = p.shape;
        addCount++;
      } else {
        if (nonAddCount >= MAX_PARTICLES) continue;
        const base = nonAddCount * INSTANCE_FLOATS;
        nonAddBuf[base + 0] = p.x;
        nonAddBuf[base + 1] = p.y;
        nonAddBuf[base + 2] = p.sizeX * scale;
        nonAddBuf[base + 3] = p.sizeY * scale;
        nonAddBuf[base + 4] = p.angle;
        nonAddBuf[base + 5] = p.r;
        nonAddBuf[base + 6] = p.g;
        nonAddBuf[base + 7] = p.b;
        nonAddBuf[base + 8] = alpha;
        nonAddBuf[base + 9] = p.shape;
        nonAddCount++;
      }
    }

    // Append active 2D ballistic / attached sticky-bomb charges (crisp metallic casing + blinking crimson LED)
    const isQuasar = this.theme === "quasar";
    for (let i = 0; i < oCount; i++) {
      const o = ordnanceVisuals[i];
      // Outer dark gunmetal octagonal charge casing (shape 5)
      if (nonAddCount < MAX_PARTICLES) {
        const base = nonAddCount * INSTANCE_FLOATS;
        nonAddBuf[base + 0] = o.x;
        nonAddBuf[base + 1] = o.y;
        nonAddBuf[base + 2] = 34;
        nonAddBuf[base + 3] = 28;
        nonAddBuf[base + 4] = o.rot;
        nonAddBuf[base + 5] = 0.16;
        nonAddBuf[base + 6] = 0.19;
        nonAddBuf[base + 7] = 0.24;
        nonAddBuf[base + 8] = 0.98;
        nonAddBuf[base + 9] = 5;
        nonAddCount++;
      }
      // Inner metallic clamp ring (shape 7)
      if (nonAddCount < MAX_PARTICLES) {
        const base = nonAddCount * INSTANCE_FLOATS;
        nonAddBuf[base + 0] = o.x;
        nonAddBuf[base + 1] = o.y;
        nonAddBuf[base + 2] = 22;
        nonAddBuf[base + 3] = 22;
        nonAddBuf[base + 4] = o.rot;
        nonAddBuf[base + 5] = 0.56;
        nonAddBuf[base + 6] = 0.62;
        nonAddBuf[base + 7] = 0.70;
        nonAddBuf[base + 8] = 0.95;
        nonAddBuf[base + 9] = 7;
        nonAddCount++;
      }
      // Blinking crimson-amber armed LED core (pulsing brighter & faster as detonation nears)
      if (o.blinkOn) {
        const ledBuf = !isQuasar ? addBuf : nonAddBuf;
        const ledCount = !isQuasar ? addCount : nonAddCount;
        if (ledCount < MAX_PARTICLES) {
          const base = ledCount * INSTANCE_FLOATS;
          const ledSize = 18 + o.urgency * 14;
          ledBuf[base + 0] = o.x;
          ledBuf[base + 1] = o.y;
          ledBuf[base + 2] = ledSize;
          ledBuf[base + 3] = ledSize;
          ledBuf[base + 4] = 0;
          ledBuf[base + 5] = 1.0;
          ledBuf[base + 6] = 0.18 + o.urgency * 0.32;
          ledBuf[base + 7] = 0.12;
          ledBuf[base + 8] = 0.98;
          ledBuf[base + 9] = 0;
          if (!isQuasar) addCount++;
          else nonAddCount++;
        }
      }
    }

    if (nonAddCount === 0 && fluidCount === 0 && addCount === 0) {
      if (this._fluidFbo && ++this._fluidIdleFrames > 180) {
        this.disposeFluidFbo();
      }
      return;
    }

    const gl = this.gl;
    if (nonAddCount > 0) {
      gl.useProgram(this.program);
      gl.uniformMatrix3fv(this.uViewProj, false, viewProj);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, nonAddBuf, 0, nonAddCount * INSTANCE_FLOATS);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nonAddCount);
    }

    // Unified Cel-Shaded 2D Metaball Fluid Pass (lazy 1/4-res FBO -> crisp ink-outlined wet oil composite)
    if (fluidCount > 0 && this.fluidFieldProgram && this.fluidCompProgram && this._ensureFluidFbo()) {
      this._fluidIdleFrames = 0;
      const vpW = gl.drawingBufferWidth || gl.canvas?.width || 1;
      const vpH = gl.drawingBufferHeight || gl.canvas?.height || 1;

      // Pass 1: Additive metaball density field accumulation into tiny offscreen FBO
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._fluidFbo);
      gl.viewport(0, 0, this._fluidW, this._fluidH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.fluidFieldProgram);
      gl.uniformMatrix3fv(this.uFluidViewProj, false, viewProj);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, fluidBuf, 0, fluidCount * INSTANCE_FLOATS);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, fluidCount);

      // Pass 2: Fullscreen cel-shaded liquid threshold + black ink rim + wet specular composite
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, vpW, vpH);
      gl.useProgram(this.fluidCompProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._fluidTex);
      gl.uniform1i(this.uFluidTex, 0);
      gl.uniform2f(this.uFluidTexelSize, 1.0 / this._fluidW, 1.0 / this._fluidH);
      gl.bindVertexArray(this.fluidCompVao);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else if (fluidCount === 0 && this._fluidFbo && ++this._fluidIdleFrames > 180) {
      this.disposeFluidFbo();
    }

    if (addCount > 0) {
      gl.useProgram(this.program);
      gl.uniformMatrix3fv(this.uViewProj, false, viewProj);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, addBuf, 0, addCount * INSTANCE_FLOATS);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, addCount);
    }

    gl.bindVertexArray(null);
  }
}

// --- Bundled from live2d/viewer/sfx.js ---
/**
 * sfx.js — Zero-dependency procedural Web Audio API sound effects for Mecha-Shark,
 * with optional CC0 audio buffer override (`registerCustomSound`).
 *
 * Modes:
 *   - "mute"   : Silent
 *   - "alerts" : Done/Error state alerts + direct touch/poke/pet/wake-up SFX (default)
 *   - "all"    : All state cues + gentle working ticks + touch interactions
 */

const ALERT_EVENTS = new Set([
  "state_done",
  "state_error",
  "state_waiting",
  "touch_pat",
  "touch_armor",
  "touch_muscle",
  "touch_tail",
  "touch_startle",
  "dmg_hammer",
  "dmg_guard",
  "dmg_laser",
  "dmg_railgun",
  "dmg_shock",
  "dmg_breach",
  "dmg_fault",
  "dmg_fire",
  "dmg_flame",
  "dmg_sticky_throw",
  "dmg_sticky_attach",
  "dmg_sticky_beep",
  "dmg_explosion",
  "dmg_sever",
  "dmg_repair",
  "retreat_land",
]);

class MechaSharkSFX {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.noiseBuffer = null;
    this.customBuffers = new Map();

    // Load persisted user preferences safely
    let savedMode = "alerts";
    let savedVol = 0.55;
    try {
      const m = localStorage.getItem("mechaShark.sfxMode");
      if (m === "mute" || m === "alerts" || m === "all") savedMode = m;
      const v = parseFloat(localStorage.getItem("mechaShark.sfxVolume"));
      if (!Number.isNaN(v)) savedVol = Math.max(0, Math.min(1, v));
    } catch (_) {}

    this.mode = savedMode;
    this.volume = savedVol;
    this._unlocked = false;
    this._suspendTimer = null;
    this._lastEndTime = 0;
  }

  _cancelIdleSuspend() {
    if (this._suspendTimer) {
      clearTimeout(this._suspendTimer);
      this._suspendTimer = null;
    }
  }

  _scheduleIdleSuspend(delayMs = 2600) {
    this._cancelIdleSuspend();
    if (!this.ctx) return;
    this._suspendTimer = setTimeout(() => {
      this._suspendTimer = null;
      if (!this.ctx || this.ctx.state !== "running") return;
      if (this.mode === "mute" || this.volume <= 0.005 || this.ctx.currentTime >= this._lastEndTime - 0.05) {
        this.ctx.suspend().catch(() => {});
      } else {
        const remMs = Math.max(250, Math.ceil((this._lastEndTime - this.ctx.currentTime) * 1000) + 200);
        this._scheduleIdleSuspend(remMs);
      }
    }, Math.max(80, delayMs));
  }

  _ensureContext(allowCreate = true) {
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return true;
    }
    if (!allowCreate) return false;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.ctx.destination);
      this._buildNoiseBuffer();
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Call on first user pointer/key gesture to unlock AudioContext cleanly. */
  unlock() {
    this._unlocked = true;
    if (this.mode !== "mute" && this.volume > 0.005) {
      this._ensureContext(true);
      this._scheduleIdleSuspend(3000);
    }
  }

  setMode(mode) {
    if (mode !== "mute" && mode !== "alerts" && mode !== "all") return;
    this.mode = mode;
    if (mode === "mute" && this.ctx && this.ctx.state === "running") {
      this._scheduleIdleSuspend(100);
    }
    try {
      localStorage.setItem("mechaShark.sfxMode", mode);
    } catch (_) {}
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
      if (this.volume <= 0.005 && this.ctx.state === "running") {
        this._scheduleIdleSuspend(120);
      }
    }
    try {
      localStorage.setItem("mechaShark.sfxVolume", String(this.volume));
    } catch (_) {}
  }

  /** Optional hook to override any procedural SFX with a CC0 audio file URL. */
  async registerCustomSound(eventName, url) {
    if (!this._ensureContext()) return false;
    const res = await fetch(url);
    if (!res.ok) return false;
    const arr = await res.arrayBuffer();
    const buf = await this.ctx.decodeAudioData(arr);
    this.customBuffers.set(eventName, buf);
    return true;
  }

  _buildNoiseBuffer() {
    const sr = this.ctx.sampleRate;
    const len = Math.floor(sr * 1.0);
    const buf = this.ctx.createBuffer(1, len, sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buf;
  }

  play(eventName, meta = {}) {
    if (this.mode === "mute" || this.volume <= 0.005) return;
    if (this.mode === "alerts" && !ALERT_EVENTS.has(eventName)) return;
    if (!this._ensureContext(this._unlocked)) return;
    if (this.ctx.state === "running") {
      this._playNow(eventName, meta);
      return;
    }
    if (this.ctx.state === "suspended") {
      const queuedAt = performance.now();
      this.ctx
        .resume()
        .then(() => {
          if (
            this.ctx &&
            this.ctx.state === "running" &&
            performance.now() - queuedAt < 250 &&
            this.mode !== "mute" &&
            this.volume > 0.005 &&
            (this.mode !== "alerts" || ALERT_EVENTS.has(eventName))
          ) {
            this._playNow(eventName, meta);
          }
        })
        .catch(() => {});
    }
  }

  _playNow(eventName, meta = {}) {
    this._cancelIdleSuspend();
    // Play custom CC0 buffer if registered
    if (this.customBuffers.has(eventName)) {
      const buf = this.customBuffers.get(eventName);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.masterGain);
      src.start();
      const endAt = this.ctx.currentTime + (buf?.duration || 0.5);
      if (endAt > this._lastEndTime) this._lastEndTime = endAt;
      this._scheduleIdleSuspend(Math.ceil((endAt - this.ctx.currentTime) * 1000) + 2200);
      return;
    }

    const now = this.ctx.currentTime;
    const happy = Math.max(0, Math.min(100, meta.happiness ?? 25)) / 100;

    switch (eventName) {
      case "state_thinking":
        this._playThinking(now);
        break;
      case "state_working":
        this._playWorking(now, 0.13);
        break;
      case "state_responding":
        this._playResponding(now);
        break;
      case "state_done":
        this._playDone(now, happy);
        break;
      case "state_error":
        this._playError(now);
        break;
      case "state_waiting":
        this._playWaiting(now);
        break;
      case "touch_pat":
        this._playPatPurr(now, happy);
        break;
      case "touch_armor":
        this._playArmorTap(now);
        break;
      case "touch_muscle":
        this._playMuscleBounce(now, meta);
        break;
      case "touch_tail":
        this._playTailWhoosh(now);
        break;
      case "touch_startle":
        this._playStartle(now);
        break;
      case "dmg_hammer":
        this._playDmgHammer(now, meta);
        break;
      case "dmg_guard":
        this._playDmgGuard(now);
        break;
      case "dmg_laser":
        this._playDmgLaser(now);
        break;
      case "dmg_railgun":
        this._playDmgRailgun(now);
        break;
      case "dmg_shock":
        this._playDmgShock(now);
        break;
      case "dmg_breach":
        this._playDmgBreach(now);
        break;
      case "dmg_fault":
        this._playDmgFault(now);
        break;
      case "dmg_fire":
        this._playDmgFire(now);
        break;
      case "dmg_flame":
        this._playDmgFlame(now);
        break;
      case "dmg_sticky_throw":
        this._playDmgStickyThrow(now);
        break;
      case "dmg_sticky_attach":
        this._playDmgStickyAttach(now);
        break;
      case "dmg_sticky_beep":
        this._playDmgStickyBeep(now, meta);
        break;
      case "dmg_explosion":
        this._playDmgExplosion(now);
        break;
      case "dmg_sever":
        this._playDmgSever(now);
        break;
      case "dmg_repair":
        this._playDmgRepair(now);
        break;
      case "retreat_land":
        this._playRetreatLand(now);
        break;
      default:
        break;
    }
    const remMs = Math.max(0, Math.ceil((this._lastEndTime - this.ctx.currentTime) * 1000));
    this._scheduleIdleSuspend(remMs + 2200);
  }

  _tone(t0, dur, freqStart, freqEnd, type, peakGain, attack = 0.01) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + dur);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peakGain, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(t0);
    const stopAt = t0 + dur + 0.02;
    osc.stop(stopAt);
    if (stopAt > this._lastEndTime) this._lastEndTime = stopAt;
  }

  _noise(t0, dur, filterType, freqStart, freqEnd, q, peakGain, attack = 0.008) {
    if (!this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = filterType;
    filt.Q.value = q;
    filt.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd !== freqStart) {
      filt.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + dur);
    }
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peakGain, t0 + Math.min(attack, dur * 0.45));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filt);
    filt.connect(g);
    g.connect(this.masterGain);
    const maxOffset = Math.max(0, this.noiseBuffer.duration - dur - 0.05);
    const startOffset = maxOffset > 0 ? Math.random() * maxOffset : 0;
    src.start(t0, startOffset);
    const stopAt = t0 + dur + 0.02;
    src.stop(stopAt);
    if (stopAt > this._lastEndTime) this._lastEndTime = stopAt;
  }

  _playThinking(now) {
    // Soft warm sonar ping
    this._tone(now, 0.30, 225, 190, "sine", 0.14, 0.032);
    this._tone(now + 0.04, 0.24, 450, 380, "triangle", 0.045, 0.028);
  }

  _playWorking(now, gain) {
    // Gentle low-fatigue data micro-tick
    this._tone(now, 0.048, 740, 960, "sine", gain, 0.008);
    this._tone(now + 0.042, 0.042, 980, 860, "sine", gain * 0.62, 0.008);
  }

  _playResponding(now) {
    // Clean 2-note ascending comm-link beep
    this._tone(now, 0.08, 620, 640, "sine", 0.16, 0.008);
    this._tone(now + 0.075, 0.11, 880, 920, "sine", 0.18, 0.008);
  }

  _playDone(now, happy) {
    // Uplifting 3-note mecha chime + brief hydraulic release hiss
    const notes = happy > 0.55 ? [587.33, 739.99, 880.0, 1174.66] : [523.25, 659.25, 783.99];
    notes.forEach((f, idx) => {
      const t = now + idx * 0.068;
      this._tone(t, 0.28, f, f * 1.005, "triangle", 0.22, 0.008);
      this._tone(t, 0.18, f * 2, f * 2, "sine", 0.07, 0.006);
    });
    // Crisp pneumatic release hiss
    this._noise(now + 0.12, 0.19, "highpass", 2800, 5200, 1.2, 0.09);
  }

  _playError(now) {
    // Crackling electrical short burst + 2-pulse low warning buzz
    this._noise(now, 0.14, "bandpass", 2600, 900, 2.0, 0.30);
    this._noise(now + 0.11, 0.09, "highpass", 3400, 1800, 1.4, 0.18);
    this._tone(now + 0.02, 0.14, 175, 132, "sawtooth", 0.16, 0.008);
    this._tone(now + 0.19, 0.18, 150, 108, "sawtooth", 0.18, 0.008);
  }

  _playWaiting(now) {
    // Polite, attentive 2-note notification ping for user input / permission prompt
    this._tone(now, 0.13, 554.37, 560.0, "sine", 0.14, 0.012);
    this._tone(now + 0.11, 0.22, 739.99, 744.0, "triangle", 0.12, 0.012);
    this._tone(now + 0.11, 0.18, 1479.98, 1479.98, "sine", 0.035, 0.010);
  }

  _playPatPurr(now, happy) {
    // Tactile brushed-titanium armor stroke + subtle hollow alloy resonance (calm, non-musical)
    const j = 0.94 + Math.random() * 0.12;
    // Silky brushed-metal surface glide
    this._noise(now, 0.155, "bandpass", 1950 * j, 2900 * j, 2.3, 0.078, 0.028);
    this._noise(now + 0.01, 0.135, "bandpass", 960 * j, 1420 * j, 1.9, 0.056, 0.026);
    // Faint sympathetic metallic hull ring (inharmonic alloy partials, very quiet)
    this._tone(now + 0.014, 0.19, 555 * j, 528 * j, "sine", 0.024, 0.022);
    this._tone(now + 0.018, 0.15, 1285 * j, 1230 * j, "sine", 0.013, 0.018);
    // Whisper-soft contented low standby warmth (warmer when happy, no buzzing LFO)
    const baseWarm = 146 + happy * 26;
    this._tone(now + 0.016, 0.24, baseWarm, baseWarm * 1.03, "sine", 0.026, 0.036);
  }

  _playArmorTap(now) {
    // Metallic armored hull knock (inharmonic resonant ping)
    this._tone(now, 0.09, 340, 210, "triangle", 0.24, 0.003);
    this._tone(now, 0.06, 890, 740, "sine", 0.11, 0.002);
    this._noise(now, 0.035, "bandpass", 1800, 1200, 2.5, 0.12);
  }

  _playMuscleBounce(now, meta = {}) {
    // Tactile matte nanosuit / neoprene polymer contact (no boomy drum pitch-drop)
    const jitter = 0.93 + Math.random() * 0.14;
    if (meta && meta.gesture === "rub") {
      // Smooth synthetic fabric glide stroke
      this._noise(now, 0.13, "bandpass", 880 * jitter, 1280 * jitter, 1.5, 0.105, 0.026);
      this._noise(now, 0.11, "bandpass", 340 * jitter, 430 * jitter, 1.2, 0.060, 0.024);
      return;
    }
    // Soft damped polymer-suit press: subtle fabric contact + gentle upward cushioned give
    this._noise(now, 0.075, "bandpass", 720 * jitter, 440 * jitter, 1.5, 0.135, 0.011);
    this._noise(now, 0.045, "bandpass", 1900 * jitter, 1220 * jitter, 1.3, 0.048, 0.007);

    const osc = this.ctx.createOscillator();
    const lp = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(195 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(232 * jitter, now + 0.075);
    lp.type = "lowpass";
    lp.frequency.value = 340;
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.062, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.088);
    osc.connect(lp);
    lp.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.105);
    this._lastEndTime = Math.max(this._lastEndTime, now + 0.11);
  }

  _playTailWhoosh(now) {
    // Fast hydraulic servo whip whoosh
    this._noise(now, 0.17, "bandpass", 420, 1950, 2.4, 0.22);
    this._tone(now, 0.14, 210, 420, "sine", 0.12, 0.01);
  }

  _playStartle(now) {
    // Quick startled servo chirp + short hydraulic snap
    this._tone(now, 0.07, 460, 860, "triangle", 0.22, 0.004);
    this._tone(now + 0.06, 0.11, 310, 220, "sawtooth", 0.11, 0.005);
    this._noise(now + 0.01, 0.08, "bandpass", 2200, 1100, 2.0, 0.15);
  }

  _playDmgHammer(now, meta = {}) {
    const j = 0.92 + Math.random() * 0.16;
    // Heavy kinetic alloy slam + metallic plate ring
    this._tone(now, 0.16, 138 * j, 46 * j, "triangle", 0.34, 0.002);
    this._tone(now, 0.14, 480 * j, 310 * j, "sine", 0.16, 0.002);
    this._tone(now + 0.006, 0.18, 1120 * j, 960 * j, "sine", meta.breach ? 0.12 : 0.08, 0.002);
    this._noise(now, 0.085, "bandpass", 1550 * j, 620 * j, 1.7, 0.28, 0.002);
  }

  _playDmgGuard(now) {
    const j = 0.95 + Math.random() * 0.10;
    // Crisp titanium forearm shield deflection clang
    this._tone(now, 0.24, 920 * j, 810 * j, "triangle", 0.22, 0.002);
    this._tone(now, 0.22, 1680 * j, 1520 * j, "sine", 0.13, 0.002);
    this._tone(now, 0.09, 260 * j, 140 * j, "sine", 0.18, 0.002);
    this._noise(now, 0.06, "highpass", 2400 * j, 1800 * j, 1.5, 0.20, 0.002);
  }

  _playDmgLaser(now) {
    const j = 0.90 + Math.random() * 0.20;
    // Focused plasma / laser cutting sizzle
    this._noise(now, 0.11, "bandpass", 3400 * j, 2200 * j, 2.6, 0.18, 0.005);
    this._tone(now, 0.10, 620 * j, 540 * j, "sawtooth", 0.055, 0.006);
  }

  _playDmgRailgun(now) {
    const j = 0.94 + Math.random() * 0.12;
    // High-velocity electromagnetic crack + piercing metallic snap
    this._noise(now, 0.095, "highpass", 1900 * j, 750 * j, 1.1, 0.34, 0.001);
    this._tone(now, 0.12, 1480 * j, 210 * j, "sawtooth", 0.18, 0.001);
    this._tone(now, 0.17, 170 * j, 52 * j, "triangle", 0.30, 0.002);
  }

  _playDmgShock(now) {
    const j = 0.90 + Math.random() * 0.20;
    // Crackling high-voltage arc discharge
    this._noise(now, 0.14, "bandpass", 3100 * j, 1200 * j, 2.4, 0.24, 0.003);
    this._tone(now, 0.15, 118 * j, 96 * j, "sawtooth", 0.14, 0.004);
    this._tone(now + 0.03, 0.10, 236 * j, 188 * j, "square", 0.06, 0.004);
  }

  _playDmgBreach(now) {
    // Shearing armor-plate fracture crunch
    this._noise(now, 0.13, "bandpass", 2100, 680, 1.6, 0.24, 0.003);
    this._tone(now + 0.02, 0.14, 720, 340, "triangle", 0.13, 0.003);
  }

  _playDmgFault(now) {
    // Short-circuit spark + dropping servo power-down whine
    this._noise(now, 0.11, "highpass", 2900, 1400, 2.0, 0.19, 0.003);
    this._tone(now + 0.02, 0.24, 520, 140, "sawtooth", 0.11, 0.008);
  }

  _playDmgFire(now) {
    // Igniting flame whoosh + hot crackle
    this._noise(now, 0.24, "bandpass", 620, 1450, 1.1, 0.22, 0.015);
    this._noise(now + 0.05, 0.14, "highpass", 2400, 3200, 1.8, 0.10, 0.006);
  }

  _playDmgFlame(now) {
    // Pressurized flamethrower gas-jet roar + crisp thermal sizzle
    const j = 0.92 + Math.random() * 0.16;
    this._noise(now, 0.15, "bandpass", 520 * j, 1080 * j, 0.9, 0.20, 0.014);
    this._noise(now, 0.12, "highpass", 2200 * j, 3100 * j, 1.5, 0.08, 0.010);
  }

  _playDmgStickyThrow(now) {
    // Snappy mechanical throw whoosh
    this._noise(now, 0.09, "bandpass", 700, 1900, 2.0, 0.14, 0.006);
    this._tone(now, 0.08, 320, 580, "sine", 0.08, 0.006);
  }

  _playDmgStickyAttach(now) {
    // Magnetic clamp clack + short arming chirp
    this._tone(now, 0.05, 420, 180, "triangle", 0.22, 0.002);
    this._noise(now, 0.035, "bandpass", 2200, 1100, 2.2, 0.15, 0.002);
    this._tone(now + 0.045, 0.065, 1180, 1340, "sine", 0.11, 0.004);
  }

  _playDmgStickyBeep(now, meta = {}) {
    // Accelerating countdown warning beep
    const u = Math.max(0, Math.min(1, Number(meta?.urgency) || 0));
    const freq = 1080 + u * 620;
    this._tone(now, 0.055, freq, freq * 1.02, "square", 0.055 + u * 0.03, 0.003);
  }

  _playDmgExplosion(now) {
    // Deep concussive sticky-bomb blast: sub-bass shock thump + sharp blast crack + metallic hull ring + shrapnel rumble
    this._tone(now, 0.46, 98, 24, "sine", 0.52, 0.002);
    this._tone(now, 0.36, 148, 32, "triangle", 0.40, 0.002);
    this._tone(now, 0.22, 240, 52, "sawtooth", 0.22, 0.002);
    this._noise(now, 0.10, "highpass", 1800, 620, 0.9, 0.42, 0.001);
    this._noise(now, 0.52, "lowpass", 1950, 180, 0.85, 0.46, 0.003);
    this._noise(now + 0.05, 0.34, "bandpass", 1400, 520, 1.1, 0.22, 0.008);
  }

  _playDmgSever(now) {
    // Heavy metallic joint shear + pneumatic hose rupture hiss + spark snap
    this._noise(now, 0.22, "bandpass", 2400, 580, 1.5, 0.30, 0.002);
    this._tone(now, 0.18, 680, 150, "sawtooth", 0.22, 0.002);
    this._tone(now + 0.01, 0.16, 1320, 420, "triangle", 0.14, 0.002);
    this._noise(now + 0.08, 0.24, "highpass", 2800, 4400, 1.3, 0.14, 0.012);
  }

  _playDmgRepair(now) {
    // Clean ascending diagnostic chime + pneumatic seal lock
    [440, 587.33, 880].forEach((f, idx) => {
      const t = now + idx * 0.055;
      this._tone(t, 0.20, f, f * 1.01, "triangle", 0.16, 0.008);
    });
    this._noise(now + 0.09, 0.12, "highpass", 2600, 4800, 1.4, 0.07, 0.006);
  }

  _playRetreatLand(now) {
    // Weighty mecha boot touchdown thud + armored knee hydraulic settle
    this._tone(now, 0.13, 112, 42, "triangle", 0.22, 0.003);
    this._tone(now, 0.11, 74, 34, "sine", 0.20, 0.004);
    this._noise(now, 0.065, "bandpass", 620, 260, 1.5, 0.13, 0.003);
    this._noise(now + 0.035, 0.095, "highpass", 2400, 4200, 1.3, 0.045, 0.010);
    this._tone(now + 0.045, 0.10, 320, 430, "sine", 0.04, 0.010);
  }
}

// --- Bundled from live2d/viewer/engine.js ---
/**
 * engine.js — Zero-dependency WebGL2 2.5D deformable mesh, full-suit synthetic-muscle
 * soft-body physics, clipping-mask renderer, and 2D particle VFX host for Mecha-Shark.
 */

const VERT_SRC = `#version 300 es
precision highp float;
precision highp int;

in vec2  aLocalPos;   // Pixel position in master canvas (0..W, 0..H)
in vec2  aTexCoord;   // Normalized UV in master canvas (0..1, 0..1)
in vec2  aBBoxFrac;   // Normalized (0..1, 0..1) inside layer's bounding box
in float aSoftWeight; // Baked 0..1 synthetic black-musculature softness weight

uniform mat3 uWorldMat;       // Layer world transform (pixel space -> pixel space)
uniform mat3 uInvMaskMat;     // Inverse world transform of clipping mask layer
uniform vec4 uMaskRect;       // (mx0, my0, mw, mh) canonical pixel rect of clipping mask texture
uniform mat3 uViewProj;       // Camera ortho projection (pixel space -> clip space)
uniform vec2 uPivotPx;        // Layer pivot in pixel space
uniform vec2 uHeadPivotPx;    // Head pivot in pixel space (used by neck_soft)
uniform vec2 uTailAxis;       // Normalized tail spine axis vector (per-character)
uniform float uTailSegLen;    // Tail FK segment length in canonical px (per-character)
uniform vec4 uTailBellyBulge; // Optional static bottom-belly rounding (px, centerX, radiusX, startY)
uniform vec4 uTorsoZones;     // (topLo, topHi, chestFadeEnd, absStart) in torso_base bbox frac.y
uniform int  uDeformMode;     // 0=rigid, 1=torso_breath, 2=tail_bend, 3=arm_pendulum, 4=legs_anchor, 5=jaw_open, 6=neck_soft, 7=eyelid_curve, 8=wing_flap, 9=brow_ridge
uniform vec4 uDeformParams;   // Mode-specific deform parameters
uniform vec4 uSoftJiggle;     // (primaryX, primaryY, secondaryX, secondaryY) in px
uniform vec4 uSoftJiggleAux;  // Independent right-side soft-body pair (chestRX, chestRY / thighRX, thighRY) in px
uniform vec2 uPelvisSoft;     // (pelvisX, pelvisY) in px for torso_base groin musculature
uniform vec4 uSoftImpulse;    // (pokeDx, pokeDy, pokeFracX, pokeFracY) localized elastic bounce
uniform int  uUseDamage;      // 1 when destruction damage mask is active on this layer
uniform sampler2D uDamageTex; // RGBA8: R=breach/internal depth, G=cracks, B=scorch, A=heat
uniform int  uHasInternalTex; // 1 when pixel-aligned rigid internal machinery texture is present
uniform vec2 uTexelSize;      // (1/rw, 1/rh) canonical pixel scale of layer texture

out vec2 vTexCoord;
out vec2 vMaskCoord;
out vec2 vLocalPos;

vec2 computeLocalizedPoke(vec2 frac) {
  vec2 d = frac - uSoftImpulse.zw;
  float dist2 = dot(d, d);
  float falloff = exp(-dist2 * 16.0);
  return uSoftImpulse.xy * falloff;
}

vec2 applyLocalDeform(vec2 pos, vec2 frac, float softW, out vec2 softDisp) {
  softDisp = vec2(0.0);
  vec2 poke = computeLocalizedPoke(frac) * softW;

  if (uDeformMode == 1) {
    // torso_breath: weld bottom outer hip border (frac.y >= 0.84) at 0 breath/lean to match legs_base,
    // while allowing center black groin musculature (frac.x 0.26..0.74, frac.y 0.72..0.99) to flex elastically.
    // Also taper soft jiggle near outer lateral & top collar borders so shoulder/neck seams never separate.
    float breath = uDeformParams.x;
    float lean = uDeformParams.y;
    float chestPuff = uDeformParams.z; // + for proud done puff, - for thinking hunch
    float upperW = smoothstep(0.84, 0.14, frac.y);
    float midChest = sin(clamp((0.84 - frac.y) / 0.84, 0.0, 1.0) * 3.14159);
    float dx = (pos.x - uPivotPx.x) * ((breath * 0.011 + chestPuff * 0.014) * midChest)
             + sin(lean) * (uPivotPx.y - pos.y) * upperW;
    float dy = -(breath * 9.0 + chestPuff * 10.0) * upperW
             + (1.0 - cos(lean)) * (uPivotPx.y - pos.y) * 0.35 * upperW;

    float edgeSafeX = smoothstep(0.06, 0.18, frac.x) * smoothstep(0.94, 0.82, frac.x);
    // Keep top collar insertion softly anchored while allowing character-calibrated upper chest flex
    float edgeSafeTop = smoothstep(uTorsoZones.x, uTorsoZones.y, frac.y);
    float chestZone = smoothstep(uTorsoZones.z, uTorsoZones.y, frac.y) * edgeSafeTop * edgeSafeX;
    float absZone = smoothstep(uTorsoZones.w, uTorsoZones.w + 0.18, frac.y) * smoothstep(0.84, 0.66, frac.y) * edgeSafeX;
    float groinX = smoothstep(0.24, 0.38, frac.x) * smoothstep(0.76, 0.62, frac.x);
    float groinY = smoothstep(0.70, 0.83, frac.y) * smoothstep(1.00, 0.93, frac.y);
    float groinZone = groinX * groinY;

    // Extra downward guard near upper chest rim so downward chest pulls stay clean while upward pushes remain lively
    float topDownGuard = smoothstep(uTorsoZones.x + 0.03, uTorsoZones.y + 0.05, frac.y);
    // Independent left/right chest soft-body blend (screen-left = char right via uSoftJiggleAux.xy, screen-right = char left via uSoftJiggle.xy)
    float rightSide = smoothstep(0.54, 0.46, frac.x);
    vec2 rawChest = mix(uSoftJiggle.xy, uSoftJiggleAux.xy, rightSide);
    vec2 chestDisp = vec2(
      rawChest.x,
      min(rawChest.y, 0.0) + max(rawChest.y, 0.0) * topDownGuard
    );
    vec2 guardedPoke = vec2(
      poke.x,
      min(poke.y, 0.0) + max(poke.y, 0.0) * mix(topDownGuard, 1.0, smoothstep(uTorsoZones.y + 0.04, uTorsoZones.y + 0.14, frac.y))
    );

    vec2 muscleJiggle = (
      chestDisp * chestZone +
      uSoftJiggle.zw * absZone +
      uPelvisSoft * groinZone
    ) * softW;
    float pokeGate = max(smoothstep(0.88, 0.72, frac.y) * edgeSafeX * edgeSafeTop, groinZone);
    softDisp = muscleJiggle + guardedPoke * pokeGate;
    return pos + vec2(dx, dy) + softDisp;
  }
  if (uDeformMode == 2) {
    // tail_bend: optional non-destructive bottom-belly fullness correction followed by
    // arc-length-preserving 3-segment spine FK + smooth LBS (zero shear, locked pelvic root)
    // uDeformParams.xyz = (a0, a1, a2) incremental segment bend angles in radians
    if (uTailBellyBulge.x > 0.01) {
      float dxNorm = clamp((frac.x - uTailBellyBulge.y) / max(0.05, uTailBellyBulge.z), -1.0, 1.0);
      float bx = 0.5 + 0.5 * cos(dxNorm * 3.14159265);
      float by = smoothstep(uTailBellyBulge.w, 0.98, frac.y);
      pos.y += uTailBellyBulge.x * bx * by;
    }
    vec2 axis = normalize(uTailAxis);
    vec2 perp = vec2(-axis.y, axis.x);
    float segL = max(80.0, uTailSegLen);

    vec2 rel = pos - uPivotPx;
    float along = dot(rel, axis);
    float across = dot(rel, perp);

    float th0 = uDeformParams.x;
    float th1 = th0 + uDeformParams.y;
    float th2 = th1 + uDeformParams.z;

    vec2 T0 = vec2(cos(th0), sin(th0));
    vec2 N0 = vec2(-T0.y, T0.x);
    vec2 T1 = vec2(cos(th1), sin(th1));
    vec2 N1 = vec2(-T1.y, T1.x);
    vec2 T2 = vec2(cos(th2), sin(th2));
    vec2 N2 = vec2(-T2.y, T2.x);

    vec2 P1 = T0 * segL;
    vec2 P2 = P1 + T1 * segL;

    vec2 qR = vec2(along, across);
    vec2 q0 = T0 * along + N0 * across;
    vec2 q1 = P1 + T1 * (along - segL) + N1 * across;
    vec2 q2 = P2 + T2 * (along - 2.0 * segL) + N2 * across;

    float u = along / segL;
    float t0 = smoothstep(-0.15, 0.55, u);
    float t1 = smoothstep(0.55, 1.45, u);
    float t2 = smoothstep(1.55, 2.45, u);
    vec2 blended = mix(qR, q0, t0);
    blended = mix(blended, q1, t1);
    blended = mix(blended, q2, t2);
    return uPivotPx + axis * blended.x + perp * blended.y;
  }
  if (uDeformMode == 3) {
    // arm_pendulum: subtle forearm/hand inertial lag below elbow + soft inner-bicep muscle bounce ONLY
    // (strictly zero soft deformation or rubber twisting on pauldrons, gauntlets, and hands)
    float lag = uDeformParams.x;
    float w = smoothstep(0.28, 1.0, frac.y);
    float w2 = w * w;
    vec2 rel = pos - uPivotPx;
    float a = lag * w2;
    float c = cos(a);
    float s = sin(a);
    vec2 basePos = uPivotPx + vec2(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
    float bicepZone = smoothstep(0.16, 0.28, frac.y) * smoothstep(0.62, 0.46, frac.y);
    vec2 armSoft = uSoftJiggle.xy * bicepZone * softW;
    softDisp = armSoft + poke * bicepZone;
    return basePos + softDisp;
  }
  if (uDeformMode == 4) {
    // legs_anchor:
    //   uDeformParams.w < 0.5  -> unified legs_base (Quasar): upper pelvis tracks torso, feet grounded
    //   0.5 <= w < 1.5         -> independent leg_left / leg_right (Mecha-Shark): upper hip tracks pelvis socket, foot grounded
    //   w >= 1.5               -> pelvis_base (Mecha-Shark): root moves via worldMat, soft groin bounce only
    float swayX = uDeformParams.x;
    float crouchY = uDeformParams.y;
    float legExtendPx = uDeformParams.z;
    float legMode = uDeformParams.w;

    if (legMode >= 1.5) {
      float pelvisZone = smoothstep(0.22, 0.44, frac.y) * smoothstep(0.98, 0.78, frac.y)
                       * smoothstep(0.24, 0.38, frac.x) * smoothstep(0.76, 0.62, frac.x);
      vec2 backingPelvis = vec2(
        uSoftJiggle.x * 0.80,
        min(uSoftJiggle.y, 0.0) * 0.92 + max(uSoftJiggle.y, 0.0) * 0.52
      );
      softDisp = (backingPelvis * pelvisZone + poke * pelvisZone) * softW;
      return pos + softDisp;
    }

    float legStretchY = legExtendPx * (
      0.46 * smoothstep(0.32, 0.60, frac.y) +
      0.54 * smoothstep(0.65, 0.86, frac.y)
    );
    if (legMode >= 0.5) {
      float hipW = smoothstep(0.92, 0.24, frac.y);
      float thighZone = smoothstep(0.14, 0.30, frac.y) * smoothstep(0.62, 0.46, frac.y);
      vec2 legSoft = uSoftJiggle.zw * thighZone * softW;
      float pokeGate = smoothstep(0.64, 0.46, frac.y) * smoothstep(0.08, 0.22, frac.y);
      softDisp = legSoft + poke * pokeGate;
      return pos + vec2(swayX * hipW, crouchY * hipW + legStretchY) + softDisp;
    }

    float hipW = smoothstep(0.92, 0.36, frac.y);
    float centerGroinCol = smoothstep(0.30, 0.41, frac.x) * smoothstep(0.70, 0.59, frac.x)
                         * smoothstep(0.48, 0.36, frac.y);
    float notCenterGroin = 1.0 - centerGroinCol;
    float pelvisZone = smoothstep(0.46, 0.24, frac.y) * smoothstep(0.06, 0.20, frac.y)
                     * smoothstep(0.24, 0.38, frac.x) * smoothstep(0.76, 0.62, frac.x);
    float thighZone = smoothstep(0.24, 0.38, frac.y) * smoothstep(0.62, 0.48, frac.y) * notCenterGroin;
    vec2 backingPelvis = vec2(
      uSoftJiggle.x * 0.80,
      min(uSoftJiggle.y, 0.0) * 0.92 + max(uSoftJiggle.y, 0.0) * 0.52
    );
    float rightSide = smoothstep(0.54, 0.46, frac.x);
    vec2 rawThigh = mix(uSoftJiggle.zw, uSoftJiggleAux.xy, rightSide);
    vec2 legSoft = (backingPelvis * pelvisZone + rawThigh * thighZone) * softW;
    float pokeGate = smoothstep(0.64, 0.48, frac.y) * smoothstep(0.10, 0.22, frac.y) * notCenterGroin;
    softDisp = legSoft + poke * pokeGate;
    return pos + vec2(swayX * hipW, crouchY * hipW + legStretchY) + softDisp;
  }
  if (uDeformMode == 5) {
    // jaw_open: pin upper cheek hinges (frac.y <= 0.36) rigidly under head_base cheeks while
    // smoothly dropping chin & lower teeth + pseudo-viseme mouth width (z) & corner lift (w)
    float open = uDeformParams.x;
    float maxDrop = uDeformParams.y;
    float mouthWidth = uDeformParams.z;
    float cornerLift = uDeformParams.w;
    float w = smoothstep(0.36, 0.90, frac.y);
    float cornerX = smoothstep(0.14, 0.42, abs(frac.x - 0.5));
    float cornerY = smoothstep(0.36, 0.58, frac.y) * smoothstep(0.96, 0.68, frac.y);
    float narrowX = (pos.x - uPivotPx.x) * ((mouthWidth - open * 0.035) * w);
    float dropY = open * maxDrop * w - cornerLift * 7.0 * cornerX * cornerY;
    return pos + vec2(narrowX, dropY);
  }
  if (uDeformMode == 6) {
    // neck_soft: keep outer metallic trapezius wings & lower torso weld 100% locked to torso_base,
    // while allowing the upper collar tips tucked behind head_base temples + inner dark neck core
    // to follow head tilt/nod seamlessly with zero side gap.
    float coreX = smoothstep(0.28, 0.40, frac.x) * smoothstep(0.72, 0.60, frac.x);
    float coreY = smoothstep(0.05, 0.24, frac.y) * smoothstep(0.86, 0.56, frac.y);
    float coreZone = coreX * coreY;

    float followY = smoothstep(0.58, 0.10, frac.y);
    float followX = smoothstep(0.18, 0.31, frac.x) * smoothstep(0.82, 0.69, frac.x);
    float upperFollow = followY * followX;

    vec2 headPivot = uHeadPivotPx;
    vec2 rel = pos - headPivot;
    float a = uDeformParams.z * upperFollow;
    float c = cos(a);
    float s = sin(a);
    vec2 rotPos = headPivot + vec2(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
    vec2 headBridge = (rotPos - pos) + uDeformParams.xy * upperFollow;

    softDisp = (uSoftJiggle.xy * coreZone + poke * coreZone) * softW;
    return pos + headBridge + softDisp;
  }
  if (uDeformMode == 7) {
    // eyelid_curve: subtle upward central arch on lower eyelid edge for satisfied smile (done / pet_happy)
    float smileArch = uDeformParams.x;
    float centerX = sin(clamp(frac.x, 0.0, 1.0) * 3.14159);
    float lowerEdge = smoothstep(0.35, 1.0, frac.y);
    float archY = -smileArch * 4.5 * centerX * centerX * lowerEdge;
    return pos + vec2(0.0, archY);
  }
  if (uDeformMode == 8) {
    // wing_flap: lock inner back-shoulder root at uPivotPx while applying smooth mechanical
    // wingtip inertial lag & calm fold/spread along outer wingspan (zero mesh folding)
    float flapAngle = uDeformParams.x;
    float tipLag = uDeformParams.y;
    float foldAmt = uDeformParams.z;
    float sideSign = uDeformParams.w; // +1 = wing_left (viewer right), -1 = wing_right (viewer left)
    vec2 rel = pos - uPivotPx;
    float spanDist = max(0.0, rel.x * sideSign);
    float spanT = clamp(spanDist / 680.0, 0.0, 1.0);
    float rootLock = smoothstep(0.03, 0.24, spanT);
    float rotA = (flapAngle * spanT + tipLag * spanT * spanT) * rootLock * sideSign;
    float c = cos(rotA);
    float s = sin(rotA);
    vec2 rpos = uPivotPx + vec2(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
    float foldIn = -rel.x * (foldAmt * 0.12) * rootLock;
    float foldDrop = foldAmt * 26.0 * spanT * rootLock;
    return rpos + vec2(foldIn, foldDrop);
  }
  if (uDeformMode == 9) {
    // brow_ridge: orbital brow-ridge deformation for browless characters.
    // Pins the lower eye-rim shadow base (frac.y >= 0.60) onto the eye socket on upward lifts
    // (eliminating white gaps in done/waiting/responding), while stretching/compressing the
    // upper brow-ridge crest (frac.y <= 0.36) and coupling eyelid closure (lidPress).
    // uDeformParams: x = mood (+ furrow/press, - raise/open), y = lidPress (0..1 eyelid coupling),
    //                z = smileArch (0..1 happy arch),
    //                w = sign (+ brow_l inner@0, - brow_r inner@1); abs(w) - 1.0 = static outer-tip drop px
    float mood = clamp(uDeformParams.x, -1.4, 1.5);
    float lidPress = clamp(uDeformParams.y, 0.0, 1.0);
    float smileArch = clamp(uDeformParams.z, 0.0, 1.0);
    float sideSign = uDeformParams.w >= 0.0 ? 1.0 : -1.0;
    float outerDropPx = clamp(abs(uDeformParams.w) - 1.0, 0.0, 14.0);

    float uInner = sideSign > 0.0 ? (1.0 - frac.x) : frac.x;
    float innerW = smoothstep(0.14, 0.86, uInner);
    float archW = sin(clamp((uInner - 0.12) / 0.76, 0.0, 1.0) * 3.14159265);

    // Account for 16px MESH_PAD: brow crest sits near frac.y ~0.18..0.36, black eye rim near frac.y ~0.60..0.67
    float upperCrest = smoothstep(0.60, 0.24, frac.y);
    float furrowVert = mix(0.28, 1.0, upperCrest);

    float furrow = max(mood, 0.0);
    float raise = max(-mood, 0.0);

    // Optional non-destructive static outer-tip level calibration (relaxes slightly on raised/happy brows
    // so the outer tip doesn't pinch into a sharp arrow angle in waiting/responding/done)
    float outerTipW = smoothstep(0.62, 0.16, uInner) * mix(0.25, 1.0, upperCrest);
    float raiseEase = clamp(raise * 0.50 + smileArch * 0.25, 0.0, 0.42);
    float staticOuterY = outerDropPx * (1.0 - raiseEase) * outerTipW;

    // Raise (done / waiting / responding): pin eye-rim base (upperCrest=0 -> 0px upward lift = ZERO white gap!)
    float raiseY = -raise * (4.6 * archW + 2.4 * innerW + 1.0 * (1.0 - innerW)) * upperCrest;
    float raiseX = sideSign * raise * 1.2 * innerW * upperCrest;

    // Happy smile arch: subtle upper crest arch while keeping orbital shadow glued to eye
    float smileY = -smileArch * 2.0 * archW * upperCrest;

    // Furrow (thinking / working / error): inner glabella plunges down & knits inward, compressing orbital ridge
    float furrowY = furrow * (10.5 * innerW + 3.2 * archW - 2.6 * (1.0 - innerW)) * furrowVert;
    float furrowX = -sideSign * furrow * 3.4 * innerW * furrowVert;

    // Eyelid / blink / drowsy coupling: subtle brow-ridge press following closing eyelid
    float lidVert = mix(0.35, 1.0, upperCrest);
    float lidY = lidPress * 4.2 * (0.45 + 0.55 * archW) * lidVert;

    return pos + vec2(furrowX + raiseX, staticOuterY + raiseY + smileY + furrowY + lidY);
  }
  return pos;
}

void main() {
  vec2 softDisp;
  vec2 deformed = applyLocalDeform(aLocalPos, aBBoxFrac, aSoftWeight, softDisp);
  // Rigid endoskeleton lock: sample a tight canonical-pixel neighborhood (~34px radius with an
  // intermediate 16px half-step so thin laser slits never slip between taps) across the denser
  // soft-muscle mesh so EVERY triangle covering exposed internal steel locks uniformly to
  // metalStiff = 1.0 (zero wobble / zero hollow parallax / zero ripple), while surrounding intact
  // exterior muscle stays elastic just ~1 cell outside the breach rim.
  if (uUseDamage == 1 && uHasInternalTex == 1 && dot(softDisp, softDisp) > 1e-6) {
    vec2 h1 = 16.0 * uTexelSize;
    vec2 r1 = 34.0 * uTexelSize;
    vec2 d1 = 24.0 * uTexelSize;
    float m = textureLod(uDamageTex, aTexCoord, 0.0).r;
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord - vec2(h1.x, 0.0), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(h1.x, 0.0), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord - vec2(0.0, h1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(0.0, h1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord - vec2(r1.x, 0.0), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(r1.x, 0.0), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord - vec2(0.0, r1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(0.0, r1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(-d1.x, -d1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2( d1.x, -d1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2(-d1.x,  d1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    m = max(m, textureLod(uDamageTex, clamp(aTexCoord + vec2( d1.x,  d1.y), vec2(0.002), vec2(0.998)), 0.0).r);
    float metalStiff = smoothstep(0.32, 0.50, m / 0.62);
    deformed -= softDisp * metalStiff;
  }
  vec3 worldPos = uWorldMat * vec3(deformed, 1.0);
  vec3 clipPos = uViewProj * worldPos;
  gl_Position = vec4(clipPos.xy, 0.0, 1.0);

  vTexCoord = aTexCoord;
  vLocalPos = aLocalPos;

  vec3 maskLocal = uInvMaskMat * worldPos;
  vMaskCoord = (maskLocal.xy - uMaskRect.xy) / max(uMaskRect.zw, vec2(1.0));
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;

in vec2 vTexCoord;
in vec2 vMaskCoord;
in vec2 vLocalPos;

uniform sampler2D uTex;
uniform sampler2D uMaskTex;
uniform int   uUseMask;
uniform vec3  uTint;
uniform float uIntensity;
uniform float uOpacity;
uniform int   uIsBloom;
uniform float uBlush;
uniform vec2  uBlushCenterR;
uniform vec2  uBlushCenterL;
uniform vec2  uBlushRadius;
uniform vec2  uBlushMouthFadeY;
uniform vec2  uTexelSize;
uniform float uSuitPattern;
uniform vec4  uPatternBounds;     // (minX, minY, maxX, maxY) in master canvas px for suit pattern
uniform float uGroinPatternScale; // 1.0 for standard, lower (~0.42) for non-standard variations on groin
uniform float uHipSeamFeather;    // 1.0 on torso_base to smoothly blend lower lateral hip-armor cut into legs_base
uniform float uCableRootFade;     // 1.0 on severed-socket dangling cables to fade top edge smoothly inside dark socket
uniform vec3  uRimColor;          // Ambient screen-edge rim light RGB (0..1)
uniform float uRimIntensity;      // 0..1 effective rim strength (scaled per layer; 0 on emissive eyes)
uniform float uRimRadius;         // Per-layer rim feather radius in canonical px (tighter on face, wider on body)
uniform sampler2D uRimMaskTex;    // Pre-baked 1/4-res R8 static ambient rim mask
uniform int   uUseRimMask;
uniform int   uUseDamage;         // 1 when destruction damage mask is active on this layer
uniform sampler2D uDamageTex;     // RGBA8: R=breach, G=cracks, B=scorch, A=live molten heat glow
uniform int   uHasInternalTex;    // 0=procedural fallback, 1=internal anatomy texture, 2=transparent plate cutout (reveals underlying layer)
uniform sampler2D uInternalTex;   // Optional pixel-aligned internal anatomy texture

out vec4 outColor;

// 1.0 on dark charcoal synthetic muscle, 0.0 on cool-steel metallic armor
float muscleToneWeight(vec3 c) {
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float cool = c.b - c.r;
  float notBright = 1.0 - smoothstep(0.34, 0.47, l);
  float notSteel = 1.0 - smoothstep(0.032, 0.056, cool);
  return notBright * notSteel;
}

// Anti-aliased procedural hexagonal tactical-suit micro-mesh in undeformed canvas pixel space
float hexWeavePattern(vec2 p, float cellPx, float pxFootprint) {
  float aaFade = smoothstep(cellPx * 0.58, cellPx * 0.22, pxFootprint);
  if (aaFade <= 0.001) return 0.0;

  vec2 q = p / cellPx;
  const vec2 s = vec2(1.0, 1.7320508);
  vec2 a = mod(q, s) - s * 0.5;
  vec2 b = mod(q - s * 0.5, s) - s * 0.5;
  vec2 gv = dot(a, a) < dot(b, b) ? a : b;
  vec2 ag = abs(gv);
  float hexDist = max(dot(ag, normalize(s)), ag.x);
  float edgeDist = 0.5 - hexDist;

  float fw = max(0.038, (pxFootprint / cellPx) * 1.15);
  float seam = 1.0 - smoothstep(0.028, 0.028 + fw, edgeDist);
  float bevel = smoothstep(0.11, 0.36, edgeDist) * 0.42;
  return (bevel - seam * 0.85) * aaFade;
}

vec3 applySuitPattern(vec3 baseRgb, vec4 rawTex, vec2 uv, vec2 localPos, float pxFootprint) {
  // Skip early when screen-space pixel footprint exceeds hex micro-weave anti-alias cutoff
  const float cellPx = 17.5;
  if (pxFootprint >= cellPx * 0.58) return baseRgb;

  float patX = smoothstep(uPatternBounds.x, uPatternBounds.x + 36.0, localPos.x)
             * smoothstep(uPatternBounds.z, uPatternBounds.z - 36.0, localPos.x);
  float patY = smoothstep(uPatternBounds.y, uPatternBounds.y + 36.0, localPos.y)
             * smoothstep(uPatternBounds.w, uPatternBounds.w - 36.0, localPos.y);
  float patBoundsMask = patX * patY;
  if (patBoundsMask * uSuitPattern <= 0.002) return baseRgb;

  float selfMuscle = muscleToneWeight(rawTex.rgb);
  if (selfMuscle <= 0.01) return baseRgb;

  // Explicit mip level avoids implicit derivative artifacts in non-uniform branches (ANGLE/D3D11)
  float tapLod = clamp(log2(max(pxFootprint, 1.0)), 0.0, 3.0);

  // Guard immediate armor-plate borders & silhouette ink outlines so they stay razor-sharp
  const vec2 guardDirs[4] = vec2[4](
    vec2(0.7071, 0.7071), vec2(-0.7071, 0.7071),
    vec2(0.7071, -0.7071), vec2(-0.7071, -0.7071)
  );
  float borderSafe = 1.0;
  for (int i = 0; i < 4; i++) {
    vec4 gTap = textureLod(uTex, uv + guardDirs[i] * 5.5 * uTexelSize, tapLod);
    float gOk = smoothstep(0.70, 0.95, gTap.a) * smoothstep(0.25, 0.65, muscleToneWeight(gTap.rgb));
    borderSafe = min(borderSafe, mix(0.22, 1.0, gOk));
  }

  // Subtle Techwear Hexagonal Micro-Mesh Pattern across synthetic suit (neck, torso, arms, thighs)
  float groinMult = 1.0;
  if (uGroinPatternScale < 0.999) {
    float yTaper = clamp((localPos.y - 1315.0) / 245.0, 0.0, 1.0);
    float halfW = mix(178.0, 102.0, yTaper);
    float dxCenter = abs(localPos.x - 876.0);
    float groinX = 1.0 - smoothstep(halfW - 44.0, halfW + 18.0, dxCenter);
    float groinY = smoothstep(1290.0, 1365.0, localPos.y) * smoothstep(1610.0, 1540.0, localPos.y);
    groinMult = mix(1.0, uGroinPatternScale, groinX * groinY);
  }

  float patMask = selfMuscle * borderSafe * patBoundsMask * uSuitPattern * groinMult;
  if (patMask <= 0.002) return baseRgb;

  float hex = hexWeavePattern(localPos, cellPx, pxFootprint);
  vec3 weaveTint = hex >= 0.0 ? vec3(0.95, 0.98, 1.05) : vec3(0.92, 0.94, 0.98);
  return clamp(baseRgb + weaveTint * (hex * 0.025 * patMask), 0.0, 1.0);
}

void main() {
  // Evaluate screen-space footprint in uniform control flow only when suit weave or fallback rim needs it
  float pxFootprint = (uSuitPattern > 0.001 || (uRimIntensity > 0.002 && uUseRimMask == 0))
    ? max(fwidth(vLocalPos.x), fwidth(vLocalPos.y))
    : 1.0;

  vec4 tex = texture(uTex, vTexCoord);
  if (tex.a < 0.004) discard;

  float maskA = 1.0;
  if (uUseMask == 1) {
    if (vMaskCoord.x < 0.0 || vMaskCoord.x > 1.0 || vMaskCoord.y < 0.0 || vMaskCoord.y > 1.0) {
      discard;
    }
    float ma = texture(uMaskTex, vMaskCoord).a;
    maskA = smoothstep(0.06, 0.28, ma);
    if (maskA < 0.004) discard;
  }

  vec3 rgb = tex.rgb * uTint * uIntensity;
  float alpha = tex.a * maskA * uOpacity;

  if (uHipSeamFeather > 0.5 && uIsBloom == 0) {
    // Smoothly feather torso_base's lower lateral hip-armor cut line into legs_base's continuous thigh plate
    // (fixes both standard and variation torso skins without touching source PNGs)
    float dx = abs(vLocalPos.x - 876.0);
    if (dx > 226.0 && vLocalPos.y > 1230.0) {
      float t = clamp((dx - 246.0) / 142.0, 0.0, 1.0);
      float cutY = mix(1326.0, 1256.0, t);
      float hipZone = smoothstep(230.0, 246.0, dx);
      float seamFade = 1.0 - hipZone * smoothstep(cutY - 14.0, cutY + 2.0, vLocalPos.y);
      alpha *= seamFade;
      if (alpha < 0.004) discard;
    }
  }

  if (uCableRootFade > 0.5 && uIsBloom == 0) {
    // Smoothly embed dangling cable roots into dark mechanical socket cavities (eliminates flat horizontal top cut)
    float rootAlpha = smoothstep(0.0, 0.18, vTexCoord.y);
    float cavityAo = mix(0.28, 1.0, smoothstep(0.0, 0.28, vTexCoord.y));
    rgb *= cavityAo;
    alpha *= rootAlpha;
    if (alpha < 0.004) discard;
  }

  float fragLum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));

  if (uSuitPattern > 0.001 && uIsBloom == 0) {
    rgb = applySuitPattern(rgb, tex, vTexCoord, vLocalPos, pxFootprint);
  }

  if (uBlush > 0.001 && uIsBloom == 0) {
    // Subtle rosy cheek blush anchored to head_base cheek plates right below the eyes
    vec2 dR = (vLocalPos - uBlushCenterR) / max(uBlushRadius, vec2(1.0));
    vec2 dL = (vLocalPos - uBlushCenterL) / max(uBlushRadius, vec2(1.0));
    float bR = exp(-dot(dR, dR) * 1.45);
    float bL = exp(-dot(dL, dL) * 1.45);
    float hatch = 0.87 + 0.13 * sin((vLocalPos.x * 0.52 + vLocalPos.y * 0.42) * 0.58);
    float cheekField = clamp(bR + bL, 0.0, 1.0) * hatch;
    float plateMask = smoothstep(0.16, 0.36, fragLum);
    float notMouth = smoothstep(uBlushMouthFadeY.x, uBlushMouthFadeY.y, vLocalPos.y);
    float blushAmt = cheekField * plateMask * notMouth * clamp(uBlush, 0.0, 1.0) * 0.50;
    rgb = mix(rgb, vec3(1.0, 0.32, 0.46), blushAmt);
  }

  if (uUseDamage == 1 && uIsBloom == 0) {
    vec4 dmg = texture(uDamageTex, vTexCoord);
    float rawBreach = dmg.r;
    float crack = dmg.g;
    float scorch = dmg.b;
    float heat = dmg.a;

    // R in [0.00..0.62] = exterior armor breach opening; R in [0.64..1.00] = exposed internal machinery damage
    float breach = clamp(rawBreach / 0.62, 0.0, 1.0);

    // Phase D4: Physical Dent / Surface Buckling Pass on battered interior exterior armor
    // Strictly guarded away from silhouette edges & dark ink lines so outline sharpness stays 100% intact.
    float dentField = clamp(crack * 0.72 + scorch * 0.45 + breach * 0.35, 0.0, 1.0);
    if (dentField > 0.14 && breach < 0.56) {
      vec2 dStep = uTexelSize * 6.0;
      float aL = textureLod(uTex, vTexCoord - vec2(dStep.x, 0.0), 0.0).a;
      float aR = textureLod(uTex, vTexCoord + vec2(dStep.x, 0.0), 0.0).a;
      float aU = textureLod(uTex, vTexCoord - vec2(0.0, dStep.y), 0.0).a;
      float aD = textureLod(uTex, vTexCoord + vec2(0.0, dStep.y), 0.0).a;
      float interiorSafe = smoothstep(0.88, 0.98, min(min(aL, aR), min(aU, aD)));
      float notInk = smoothstep(0.08, 0.22, fragLum);
      float dentWeight = interiorSafe * notInk * (1.0 - smoothstep(0.28, 0.56, breach));
      if (dentWeight > 0.01) {
        vec4 dL = texture(uDamageTex, vTexCoord - vec2(dStep.x, 0.0));
        vec4 dR = texture(uDamageTex, vTexCoord + vec2(dStep.x, 0.0));
        vec4 dU = texture(uDamageTex, vTexCoord - vec2(0.0, dStep.y));
        vec4 dD = texture(uDamageTex, vTexCoord + vec2(0.0, dStep.y));
        float fL = dL.g * 0.72 + dL.b * 0.45 + clamp(dL.r / 0.62, 0.0, 1.0) * 0.35;
        float fR = dR.g * 0.72 + dR.b * 0.45 + clamp(dR.r / 0.62, 0.0, 1.0) * 0.35;
        float fU = dU.g * 0.72 + dU.b * 0.45 + clamp(dU.r / 0.62, 0.0, 1.0) * 0.35;
        float fD = dD.g * 0.72 + dD.b * 0.45 + clamp(dD.r / 0.62, 0.0, 1.0) * 0.35;
        vec2 dentGrad = vec2(fR - fL, fD - fU);
        // Subtle inward concave UV buckle (max <= 3.0 canonical px) preserving crisp ink & silhouettes
        vec2 buckleUv = clamp(dentGrad * 3.0 * dentWeight, vec2(-3.0), vec2(3.0)) * uTexelSize;
        vec4 buckledTex = texture(uTex, vTexCoord + buckleUv);
        if (buckledTex.a > 0.92) {
          float bLum = dot(buckledTex.rgb, vec3(0.299, 0.587, 0.114));
          float keepInk = smoothstep(0.08, 0.20, bLum);
          rgb = mix(rgb, buckledTex.rgb * uTint * uIntensity, dentWeight * keepInk * 0.65);
        }
        // Directional metallic concave shading (recessed upper-left shadow + lower-right specular crease)
        float slope = clamp(dot(dentGrad, vec2(0.7071, 0.7071)) * 1.45, -0.45, 0.45) * dentWeight;
        rgb = clamp(rgb * (1.0 + slope * 0.34) + max(0.0, slope) * vec3(0.07, 0.08, 0.10), 0.0, 1.0);
      }
    }

    if (scorch > 0.01) {
      rgb = mix(rgb, rgb * vec3(0.20, 0.19, 0.21), clamp(scorch * 0.78, 0.0, 0.78));
    }
    if (crack > 0.02) {
      float cEdge = smoothstep(0.08, 0.44, crack) * (1.0 - smoothstep(0.44, 0.85, crack));
      float cCore = smoothstep(0.30, 0.78, crack);
      rgb = mix(rgb, rgb * 1.24 + vec3(0.07, 0.08, 0.10), cEdge * 0.58);
      rgb = mix(rgb, vec3(0.04, 0.05, 0.07), cCore * 0.88);
    }
    if (breach > 0.04) {
      // High-frequency spatial micro-chip perturbation breaks up 1/4-res mask smoothness cleanly
      vec2 mp = vLocalPos * 0.055;
      float microChip = (sin(mp.x * 2.1 + cos(mp.y * 1.7) * 1.9) * 0.55 +
                         cos(mp.y * 3.3 - sin(mp.x * 2.7) * 1.4) * 0.45) * 0.075;
      float jaggedBreach = clamp(breach + microChip * smoothstep(0.10, 0.45, breach) * (1.0 - smoothstep(0.68, 0.95, breach)), 0.0, 1.0);

      vec2 bOff = uTexelSize * 4.5;
      float bTL = clamp(texture(uDamageTex, vTexCoord - bOff).r / 0.62, 0.0, 1.0);
      float bBR = clamp(texture(uDamageTex, vTexCoord + bOff).r / 0.62, 0.0, 1.0);
      float outerLip = smoothstep(0.24, 0.48, jaggedBreach) * (1.0 - smoothstep(0.48, 0.68, jaggedBreach));
      float innerHole = smoothstep(0.46, 0.60, jaggedBreach);

      vec3 innerRgb = vec3(0.0);
      float innerAlpha = 1.0;
      if (uHasInternalTex == 1) {
        // Zero-parallax lock: VERT_SRC already stiffens elastic softDisp on breached regions while
        // preserving structural breath/lean/recoil, so vTexCoord eliminates hollow gaps AND wobble.
        vec2 intUv = vTexCoord;
        vec4 iTex = texture(uInternalTex, intUv);
        innerAlpha = iTex.a;
        innerRgb = iTex.rgb;

        float intDmgRaw = clamp((rawBreach - 0.62) / 0.38, 0.0, 1.0);
        float intCrackLoc = crack;

        if ((intDmgRaw > 0.008 || intCrackLoc > 0.04) && innerAlpha > 0.85) {
          float iBaseLum = dot(innerRgb, vec3(0.299, 0.587, 0.114));
          // Protect dark ink outlines & pipe seams from crushing or wobbling
          float iNotInk = smoothstep(0.08, 0.22, iBaseLum);
          if (iNotInk > 0.01) {
            // Internal-only concave depth gradient (strips exterior breach 0..0.62 before differencing)
            vec2 idStep = uTexelSize * 8.0;
            float dL = clamp((texture(uDamageTex, intUv - vec2(idStep.x, 0.0)).r - 0.62) / 0.38, 0.0, 1.0);
            float dR = clamp((texture(uDamageTex, intUv + vec2(idStep.x, 0.0)).r - 0.62) / 0.38, 0.0, 1.0);
            float dU = clamp((texture(uDamageTex, intUv - vec2(0.0, idStep.y)).r - 0.62) / 0.38, 0.0, 1.0);
            float dD = clamp((texture(uDamageTex, intUv + vec2(0.0, idStep.y)).r - 0.62) / 0.38, 0.0, 1.0);
            vec2 iGrad = vec2(dR - dL, dD - dU);

            // 1) Ink-safe micro-buckle (<= 1.2px) on smooth metallic faces only (never bends dark outlines/pipes)
            float buckleW = iNotInk * smoothstep(0.04, 0.40, intDmgRaw);
            if (buckleW > 0.05) {
              vec2 iBuckleUv = clamp(iGrad * 3.2 * buckleW, vec2(-1.2), vec2(1.2)) * uTexelSize;
              vec4 bInner = texture(uInternalTex, clamp(intUv + iBuckleUv, vec2(0.002), vec2(0.998)));
              if (bInner.a > 0.92) {
                float bLum = dot(bInner.rgb, vec3(0.299, 0.587, 0.114));
                float safeBoth = smoothstep(0.14, 0.26, min(iBaseLum, bLum));
                innerRgb = mix(innerRgb, bInner.rgb, safeBoth * 0.72);
              }
            }

            // 2) True 3D neutral-metal concave dent shading (top-left cast shadow wall vs bottom-right specular crease)
            // Smooth C1 bell depth with calibrated dynamic range (down to 0.34x on steep shadowed wall, NO flat puddle!)
            float concaveSlope = dot(iGrad, vec2(0.7071, 0.7071));
            float bowlAO = pow(intDmgRaw, 1.15) * 0.46;
            float wallShadow = clamp(concaveSlope * 1.65, 0.0, 0.46);
            float wallLight = clamp(-concaveSlope * 2.15, 0.0, 0.55) * smoothstep(0.02, 0.22, intDmgRaw);

            float darkFactor = clamp(1.0 - (bowlAO + wallShadow) * iNotInk, 0.34, 1.0);
            innerRgb *= darkFactor * vec3(0.97, 0.98, 1.01);
            innerRgb = clamp(
              innerRgb * (1.0 + wallLight * 0.38 * iNotInk) + vec3(0.18, 0.19, 0.21) * wallLight * iNotInk,
              0.0,
              1.0
            );

            // 3) Crisp exterior-style metallic spiderweb cracks & scratches (bright bare-steel edge + calibrated dark core)
            float crackGate = smoothstep(0.03, 0.18, intDmgRaw) * iNotInk;
            if (intCrackLoc > 0.04 && crackGate > 0.01) {
              float cEdge = smoothstep(0.12, 0.44, intCrackLoc) * (1.0 - smoothstep(0.44, 0.80, intCrackLoc)) * crackGate;
              float cCore = smoothstep(0.38, 0.80, intCrackLoc) * crackGate;
              innerRgb = mix(innerRgb, clamp(innerRgb * 1.28 + vec3(0.09, 0.10, 0.11), 0.0, 0.94), cEdge * 0.55);
              innerRgb = mix(innerRgb, vec3(0.08, 0.09, 0.11), cCore * 0.70);
            }
          }
        }
      } else if (uHasInternalTex == 0) {
        // High-res recessed carbon myofibril weave + matte gunmetal struts + copper conduit hint
        vec2 p = vLocalPos;
        float fiberWave = sin(p.x * 0.22 + sin(p.y * 0.06) * 2.2) * 0.5 + 0.5;
        float crossStrut = smoothstep(0.82, 0.96, abs(sin(p.y * 0.095 + p.x * 0.02)));
        float ribFin = smoothstep(0.76, 0.94, abs(sin(p.x * 0.14 - p.y * 0.03)));
        float pipeMask = smoothstep(0.92, 0.98, abs(sin((p.x + p.y) * 0.045)));
        vec3 fiberCol = mix(vec3(0.10, 0.11, 0.13), vec3(0.19, 0.21, 0.24), fiberWave);
        innerRgb = mix(fiberCol, vec3(0.34, 0.38, 0.43), crossStrut * 0.65 + ribFin * 0.28);
        innerRgb = mix(innerRgb, vec3(0.44, 0.30, 0.18), pipeMask * 0.38);
        float intDmg = smoothstep(0.64, 0.98, rawBreach);
        if (intDmg > 0.005) {
          float sootAmt = clamp(intDmg * 0.22 + scorch * 0.08, 0.0, 0.24);
          innerRgb *= (1.0 - sootAmt * 0.55);
        }
      }

      // Overhang drop shadow inside breach + crisp sheared metallic thickness bevel on the lip
      float shadowLip = clamp((1.0 - bTL) * 0.78 + (1.0 - jaggedBreach) * 0.44, 0.0, 0.82);
      innerRgb *= mix(vec3(1.0), vec3(0.58, 0.60, 0.64), shadowLip * 0.78);
      float bevelLight = clamp(0.42 + (bBR - bTL) * 0.85, 0.16, 0.96);
      vec3 bevelCol = mix(vec3(0.20, 0.23, 0.28), vec3(0.72, 0.78, 0.85), bevelLight);

      if (uHasInternalTex == 2) {
        // Transparent exterior-plate breach cutout (e.g. brow_l / brow_r reveals underlying head_base cleanly)
        float holeAlpha = alpha * (1.0 - innerHole);
        float lipAlpha = max(holeAlpha, alpha * outerLip * 0.92);
        rgb = mix(rgb, bevelCol, outerLip * 0.78);
        alpha = lipAlpha;
        if (alpha < 0.004) discard;
      } else if (uHasInternalTex == 1) {
        // True transparent cutout ONLY where internal illustration itself is hollow/empty
        // (e.g. tail_back rib gaps or outer pauldron/thigh armor margins beyond the inner frame)
        float holeAlpha = mix(alpha, alpha * innerAlpha, innerHole);
        float lipAlpha = max(holeAlpha, alpha * outerLip * 0.92);
        float validInner = smoothstep(0.06, 0.28, innerAlpha);
        vec3 safeInnerRgb = mix(bevelCol * 0.38, innerRgb, validInner);
        rgb = mix(rgb, safeInnerRgb, innerHole);
        rgb = mix(rgb, bevelCol, outerLip * 0.72);
        alpha = lipAlpha;
        if (alpha < 0.004) discard;
      } else {
        rgb = mix(rgb, innerRgb, innerHole);
        rgb = mix(rgb, bevelCol, outerLip * 0.72);
      }
    }
    if (heat > 0.08) {
      float hVis = smoothstep(0.08, 0.92, heat);
      vec3 hotCol = mix(vec3(1.0, 0.52, 0.10), vec3(1.0, 0.95, 0.70), smoothstep(0.38, 0.92, heat));
      rgb = mix(rgb, hotCol, clamp(hVis * 0.92, 0.0, 0.95));
    }
  }

  if (uRimIntensity > 0.002 && uIsBloom == 0) {
    float rimFactor = 0.0;
    if (uUseRimMask == 1) {
      // Fast path: 1-tap pre-baked 1/4-res R8 static rim mask (~90% less fragment texture bandwidth)
      rimFactor = texture(uRimMaskTex, vTexCoord).r;
    } else if (fragLum > 0.035) {
      // Fallback inline 10-tap path (skips dark ink pixels early before texture fetches)
      float rimLod = clamp(log2(max(pxFootprint, 1.0)), 0.0, 2.5);
      vec2 r1 = (uRimRadius * 0.48) * uTexelSize;
      vec2 r2 = uRimRadius * uTexelSize;
      float nearEdge =
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2(-1.0,  0.0) * r1, rimLod).a) * 0.90 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2(-0.7071, -0.7071) * r1, rimLod).a) * 1.00 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 0.0, -1.0) * r1, rimLod).a) * 0.85 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 0.7071, -0.7071) * r1, rimLod).a) * 0.70 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 1.0,  0.0) * r1, rimLod).a) * 0.55;
      float wideEdge =
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2(-1.0,  0.0) * r2, rimLod).a) * 0.90 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2(-0.7071, -0.7071) * r2, rimLod).a) * 1.00 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 0.0, -1.0) * r2, rimLod).a) * 0.85 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 0.7071, -0.7071) * r2, rimLod).a) * 0.70 +
        max(0.0, tex.a - textureLod(uTex, vTexCoord + vec2( 1.0,  0.0) * r2, rimLod).a) * 0.55;
      float rimWrap = smoothstep(0.05, 0.92, nearEdge * 0.45 + wideEdge * 0.55);
      float surfaceWeight = 1.0 - muscleToneWeight(tex.rgb) * 0.22;
      float notInk = smoothstep(0.035, 0.12, fragLum);
      rimFactor = rimWrap * surfaceWeight * notInk;
    }
    if (rimFactor > 0.002) {
      float rimAmt = rimFactor * uRimIntensity * 0.42;
      vec3 rimTarget = clamp(mix(rgb, uRimColor, 0.74) * 1.14 + uRimColor * 0.10, 0.0, 1.0);
      rgb = mix(rgb, rimTarget, clamp(rimAmt, 0.0, 0.55));
    }
  }

  if (uIsBloom == 1) {
    // Only bloom bright parts of the iris (keeps dark shark slit pupil dark!)
    float lum = max(tex.r, max(tex.g, tex.b));
    float bloomMask = smoothstep(0.35, 0.85, lum);
    outColor = vec4(rgb * bloomMask, alpha * bloomMask);
  } else {
    outColor = vec4(rgb, alpha);
  }
}
`;

// One-shot offscreen FBO pre-bake shader for static `torso_base` 20-tap crevice softening.
// Bakes `uSuitSmooth` once on texture load / slider change so per-frame draw uses 0 blur taps.
const SUIT_BAKE_VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[6] = vec2[6](
  vec2(-1.0, -1.0), vec2( 1.0, -1.0), vec2(-1.0,  1.0),
  vec2( 1.0, -1.0), vec2( 1.0,  1.0), vec2(-1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// One-shot offscreen 1/4-res R8 pre-bake shader for static 10-tap Ambient Rim factor
const RIM_BAKE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2  uTexelSize; // (1/rw, 1/rh) in full-res texture space
uniform float uRimRadius;
out vec4 outColor;

float muscleToneWeight(vec3 c) {
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float cool = c.b - c.r;
  float notBright = 1.0 - smoothstep(0.34, 0.47, l);
  float notSteel = 1.0 - smoothstep(0.032, 0.056, cool);
  return notBright * notSteel;
}

void main() {
  vec4 tex = textureLod(uTex, vUv, 1.5);
  if (tex.a < 0.01) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  float rimLum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
  if (rimLum <= 0.035) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 r1 = (uRimRadius * 0.48) * uTexelSize;
  vec2 r2 = uRimRadius * uTexelSize;
  float nearEdge =
    max(0.0, tex.a - textureLod(uTex, vUv + vec2(-1.0,  0.0) * r1, 1.5).a) * 0.90 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2(-0.7071, -0.7071) * r1, 1.5).a) * 1.00 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 0.0, -1.0) * r1, 1.5).a) * 0.85 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 0.7071, -0.7071) * r1, 1.5).a) * 0.70 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 1.0,  0.0) * r1, 1.5).a) * 0.55;
  float wideEdge =
    max(0.0, tex.a - textureLod(uTex, vUv + vec2(-1.0,  0.0) * r2, 1.5).a) * 0.90 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2(-0.7071, -0.7071) * r2, 1.5).a) * 1.00 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 0.0, -1.0) * r2, 1.5).a) * 0.85 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 0.7071, -0.7071) * r2, 1.5).a) * 0.70 +
    max(0.0, tex.a - textureLod(uTex, vUv + vec2( 1.0,  0.0) * r2, 1.5).a) * 0.55;
  float rimWrap = smoothstep(0.05, 0.92, nearEdge * 0.45 + wideEdge * 0.55);
  float surfaceWeight = 1.0 - muscleToneWeight(tex.rgb) * 0.22;
  float notInk = smoothstep(0.035, 0.12, rimLum);
  outColor = vec4(clamp(rimWrap * surfaceWeight * notInk, 0.0, 1.0), 0.0, 0.0, 1.0);
}
`;

const SUIT_BAKE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec4  uTexRect;   // (rx0, ry0, rw, rh) canonical px
uniform vec2  uTexelSize; // (1/rw, 1/rh)
uniform float uSuitSmooth;
out vec4 outColor;

float muscleToneWeight(vec3 c) {
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float cool = c.b - c.r;
  float notBright = 1.0 - smoothstep(0.34, 0.47, l);
  float notSteel = 1.0 - smoothstep(0.032, 0.056, cool);
  return notBright * notSteel;
}

void main() {
  vec4 rawTex = textureLod(uTex, vUv, 0.0);
  if (rawTex.a < 0.004 || uSuitSmooth <= 0.001) {
    outColor = rawTex;
    return;
  }
  vec2 localPos = uTexRect.xy + vUv * uTexRect.zw;
  float ySmooth = smoothstep(488.0, 540.0, localPos.y) * smoothstep(1405.0, 1295.0, localPos.y);
  float xSmooth = smoothstep(420.0, 495.0, localPos.x) * smoothstep(1332.0, 1257.0, localPos.x);
  if (ySmooth * xSmooth * uSuitSmooth <= 0.002) {
    outColor = rawTex;
    return;
  }
  float selfMuscle = muscleToneWeight(rawTex.rgb);
  if (selfMuscle <= 0.01) {
    outColor = rawTex;
    return;
  }
  const vec2 guardDirs[4] = vec2[4](
    vec2(0.7071, 0.7071), vec2(-0.7071, 0.7071),
    vec2(0.7071, -0.7071), vec2(-0.7071, -0.7071)
  );
  float borderSafe = 1.0;
  for (int i = 0; i < 4; i++) {
    vec4 gTap = textureLod(uTex, vUv + guardDirs[i] * 5.5 * uTexelSize, 0.0);
    float gOk = smoothstep(0.70, 0.95, gTap.a) * smoothstep(0.25, 0.65, muscleToneWeight(gTap.rgb));
    borderSafe = min(borderSafe, mix(0.22, 1.0, gOk));
  }
  float smoothMask = selfMuscle * borderSafe * ySmooth * xSmooth * uSuitSmooth;
  if (smoothMask <= 0.002) {
    outColor = rawTex;
    return;
  }
  const vec2 dirsA[8] = vec2[8](
    vec2( 1.0,  0.0), vec2(-1.0,  0.0), vec2( 0.0,  1.0), vec2( 0.0, -1.0),
    vec2( 0.7071,  0.7071), vec2(-0.7071,  0.7071), vec2( 0.7071, -0.7071), vec2(-0.7071, -0.7071)
  );
  const vec2 dirsB[8] = vec2[8](
    vec2( 0.9239,  0.3827), vec2(-0.9239,  0.3827), vec2( 0.9239, -0.3827), vec2(-0.9239, -0.3827),
    vec2( 0.3827,  0.9239), vec2(-0.3827,  0.9239), vec2( 0.3827, -0.9239), vec2(-0.3827, -0.9239)
  );
  vec3 sumAvg = vec3(0.0);
  float wAvg = 0.0;
  vec3 sumFill = vec3(0.0);
  float wFill = 0.0;
  for (int i = 0; i < 8; i++) {
    vec4 t1 = textureLod(uTex, vUv + dirsA[i] * 11.0 * uTexelSize, 0.0);
    float m1 = smoothstep(0.65, 0.95, t1.a) * muscleToneWeight(t1.rgb);
    float l1 = dot(t1.rgb, vec3(0.299, 0.587, 0.114));
    float f1 = m1 * smoothstep(0.07, 0.21, l1);
    sumAvg += t1.rgb * m1;
    wAvg += m1;
    sumFill += t1.rgb * f1;
    wFill += f1;

    vec4 t2 = textureLod(uTex, vUv + dirsB[i] * 24.0 * uTexelSize, 0.0);
    float m2 = smoothstep(0.65, 0.95, t2.a) * muscleToneWeight(t2.rgb) * 0.85;
    float l2 = dot(t2.rgb, vec3(0.299, 0.587, 0.114));
    float f2 = m2 * smoothstep(0.07, 0.21, l2);
    sumAvg += t2.rgb * m2;
    wAvg += m2;
    sumFill += t2.rgb * f2;
    wFill += f2;
  }
  vec3 rgb = rawTex.rgb;
  if (wAvg > 0.05) {
    vec3 neighAvg = sumAvg / wAvg;
    vec3 neighFill = wFill > 0.05 ? (sumFill / wFill) : neighAvg;
    vec3 fillTarget = mix(neighAvg, neighFill, 0.62);
    float curLum = dot(rgb, vec3(0.299, 0.587, 0.114));
    float targetLum = dot(fillTarget, vec3(0.299, 0.587, 0.114));
    float creviceDepth = clamp((targetLum - curLum) / max(targetLum, 0.08), 0.0, 1.0);
    float liftAmt = smoothstep(0.06, 0.62, creviceDepth) * 0.80 * smoothMask;
    rgb = mix(rgb, fillTarget, liftAmt);
    float postLum = dot(rgb, vec3(0.299, 0.587, 0.114));
    float specExcess = clamp((postLum - 0.245) / 0.17, 0.0, 1.0);
    vec3 matteCap = mix(neighAvg, vec3(0.235, 0.240, 0.255), 0.45);
    rgb = mix(rgb, matteCap, specExcess * 0.56 * smoothMask);
    float floorGap = clamp((0.175 - postLum) / 0.175, 0.0, 1.0);
    rgb = mix(rgb, max(rgb, vec3(0.165, 0.168, 0.178)), floorGap * 0.42 * smoothMask);
  }
  outColor = vec4(rgb, rawTex.a);
}
`;

// --- Compact 3x3 column-major matrix utilities (GLSL mat3 convention) ---
function mat3Identity() {
  return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
}

function mat3MultiplyInto(a, b, out) {
  const a0 = a[0], a1 = a[1], a2 = a[2];
  const a3 = a[3], a4 = a[4], a5 = a[5];
  const a6 = a[6], a7 = a[7], a8 = a[8];
  for (let col = 0; col < 3; col++) {
    const o = col * 3;
    const b0 = b[o + 0];
    const b1 = b[o + 1];
    const b2 = b[o + 2];
    out[o + 0] = a0 * b0 + a3 * b1 + a6 * b2;
    out[o + 1] = a1 * b0 + a4 * b1 + a7 * b2;
    out[o + 2] = a2 * b0 + a5 * b1 + a8 * b2;
  }
  return out;
}

function mat3InvertInto(m, out) {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[3], a11 = m[4], a12 = m[5];
  const a20 = m[6], a21 = m[7], a22 = m[8];

  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;

  let det = a00 * b01 + a01 * b11 + a02 * b21;
  if (Math.abs(det) < 1e-8) {
    out[0] = 1; out[1] = 0; out[2] = 0;
    out[3] = 0; out[4] = 1; out[5] = 0;
    out[6] = 0; out[7] = 0; out[8] = 1;
    return out;
  }
  det = 1.0 / det;

  out[0] = b01 * det;
  out[1] = (-a22 * a01 + a02 * a21) * det;
  out[2] = (a12 * a01 - a02 * a11) * det;
  out[3] = b11 * det;
  out[4] = (a22 * a00 - a02 * a20) * det;
  out[5] = (-a12 * a00 + a02 * a10) * det;
  out[6] = b21 * det;
  out[7] = (-a21 * a00 + a01 * a20) * det;
  out[8] = (a11 * a00 - a01 * a10) * det;
  return out;
}

/**
 * Local transform around pivot (px, py) in pixel coordinates:
 * T(pivot + (tx, ty)) * R(rot) * S(sx, sy) * T(-pivot)
 */
function mat3LocalPivotInto(px, py, tx, ty, rot, sx, sy, out) {
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const m00 = c * sx;
  const m01 = s * sx;
  const m10 = -s * sy;
  const m11 = c * sy;
  const ox = px + tx - (m00 * px + m10 * py);
  const oy = py + ty - (m01 * px + m11 * py);
  out[0] = m00; out[1] = m01; out[2] = 0;
  out[3] = m10; out[4] = m11; out[5] = 0;
  out[6] = ox;  out[7] = oy;  out[8] = 1;
  return out;
}

const DEFORM_MODE_MAP = {
  rigid: 0,
  torso_breath: 1,
  tail_bend: 2,
  arm_pendulum: 3,
  legs_anchor: 4,
  jaw_open: 5,
  neck_soft: 6,
  eyelid_curve: 7,
  wing_flap: 8,
  brow_ridge: 9,
};

function smoothstepJS(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

class WebGL2RigEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", {
      alpha: true,
      depth: false,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!this.gl) {
      throw new Error("WebGL2 is not supported in this browser.");
    }

    this.manifest = null;
    this.assetsBaseUrl = "../assets/";
    this.customImageLoader = null;
    this.currentVariant = "default";
    this._layerAssetCache = new Map();
    this.layers = [];
    this._renderLayers = [];
    this.layerMap = new Map();
    this.canvasWidth = 1752;
    this.canvasHeight = 2336;
    this.headPivotPx = [876.0, 385.0];
    this.tailAxis = [0.921728, 0.387837];
    this.tailSegLen = 280.0;
    this.tailBellyBulge = [0.0, 0.5, 0.25, 0.7];
    this.torsoZones = [0.18, 0.30, 0.62, 0.38];
    this.legExtendPx = 0.0;
    this.features = {
      hipSeamFeather: true,
      suitFinish: true,
      softMuscle: true,
      vfxTheme: "shark",
    };
    this.blushCfg = {
      rightCenter: [784.0, 298.0],
      leftCenter: [968.0, 298.0],
      radius: [40.0, 21.0],
      mouthFadeY: [324.0, 304.0],
    };

    // Camera state (smoothly lerped toward target)
    this.camera = { centerX: 0.5, centerY: 0.505, zoom: 1.0 };
    this.cameraTarget = { centerX: 0.5, centerY: 0.505, zoom: 1.0 };
    this.viewBottomInset = 0.0;
    this.viewBottomInsetTarget = 0.0;
    this.viewBottomInsetVel = 0.0;
    // Retreat / Peek / Hop-Out presentation transform in NDC space (0-alloc)
    this.retreatOffsetX = 0.0;
    this.retreatOffsetY = 0.0;
    this.retreatRot = 0.0;
    this.retreatPeekAmount = 0.35; // 0.15..0.65 user-configurable peek exposure
    this.jumpKinematics = {
      active: false,
      phase: "none", // "none" | "antic" | "flight" | "settle" | "hide_hop"
      u: 0.0,
      inward: -1,
      lean: 0.0,
      airLift: 0.0,
      crouchAmt: 0.0,
      lookAhead: 0.0,
    };
    this._retreatAnim = {
      active: false,
      mode: "visible", // "visible" | "peek" | "hide"
      edge: "right",   // "left" | "right"
      fromX: 0.0,
      fromY: 0.0,
      fromRot: 0.0,
      toX: 0.0,
      toY: 0.0,
      toRot: 0.0,
      elapsed: 0.0,
      duration: 0.28,
      isHopOut: false,
      isHideHop: false,
      anticDur: 0.0,
      flightDur: 0.34,
      settleDur: 0.24,
      hopPeakY: 0.14,
      launchY: 0.0,
      launchRot: 0.0,
      landY: -0.042,
      skidPeakX: 0.036,
      landFired: false,
      settleFired: false,
    };
    this.onRetreatHopLand = null;
    this.onRetreatSettled = null;
    this.suitSmooth = 0.78;
    this.suitPattern = 0.65;
    this.rimEnabled = true;
    this.rimIntensity = 0.35;
    this.rimColor = [0.48, 0.58, 0.72];
    this.rimColorTarget = [0.48, 0.58, 0.72];
    this.rimStrength = 0.24;
    this.rimStrengthTarget = 0.24;
    this.vfx = new WebGL2ParticleVFX(this.gl);
    this.vfx.setLayerPointResolver((layerId, lx, ly) => {
      const layer = this.layerMap.get(layerId);
      if (!layer || (layer.pose && layer.pose.opacity <= 0.01)) return null;
      return this.transformLayerPoint(layerId, lx, ly);
    });
    this._identityMat = mat3Identity();
    this._lastViewProj = mat3Identity();
    this._lastInvViewProj = mat3Identity();
    this._tmpLocalMat = mat3Identity();
    this._tmpBloomLocal = mat3Identity();
    this._tmpBloomWorld = mat3Identity();
    this._tailF = [0, 0];
    this._tailFx = [0, 0];
    this._tailFy = [0, 0];
    this._tailUnw = [0, 0];
    this._scratchCanvas = null;
    this._scratchCtx = null;
    this._canvasRect = null;
    this._needsResize = true;
    this._staticUniformsDirty = true;
    this._bakeProgram = null;
    this._bakeUniforms = null;
    this._bakeVao = null;
    this._bakeFbo = null;
    this._rimBakeProgram = null;
    this._rimBakeUniforms = null;
    this._rimBakeUnsupported = false;
    this._rimFboValidated = false;
    this._bakedTorsoTex = null;
    this._bakedTorsoW = 0;
    this._bakedTorsoH = 0;
    this._bakedTorsoSrcTex = null;
    this._bakedTorsoSmooth = -1;
    this._bakeUnsupported = false;
    this._variantReqId = 0;
    this._internalReqId = 0;
    this._damagedReqId = 0;
    this._guardReqId = 0;
    this._layerInternalPromises = new Map();
    this._guardInternalPromises = new Map();
    this._guardPosesPromise = null;
    this._danglingLoadPromise = null;
    this._torsoLayer = null;
    this._cachedFootSoles = null;
    this._danglingAssets = new Map();
    this._danglingStripMesh = null;
    this.destruction = null;
    this.contextLost = false;
    this.onContextRestored = null;

    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.contextLost = true;
    });
    this.canvas.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      if (typeof this.onContextRestored === "function") {
        this.onContextRestored();
      }
    });

    this._initProgram();
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`Shader compile error: ${log}`);
    }
    return sh;
  }

  _initProgram() {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, VERT_SRC);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = prog;

    this.attribs = {
      localPos: gl.getAttribLocation(prog, "aLocalPos"),
      texCoord: gl.getAttribLocation(prog, "aTexCoord"),
      bboxFrac: gl.getAttribLocation(prog, "aBBoxFrac"),
      softWeight: gl.getAttribLocation(prog, "aSoftWeight"),
    };

    this.uniforms = {
      worldMat: gl.getUniformLocation(prog, "uWorldMat"),
      invMaskMat: gl.getUniformLocation(prog, "uInvMaskMat"),
      maskRect: gl.getUniformLocation(prog, "uMaskRect"),
      viewProj: gl.getUniformLocation(prog, "uViewProj"),
      pivotPx: gl.getUniformLocation(prog, "uPivotPx"),
      headPivotPx: gl.getUniformLocation(prog, "uHeadPivotPx"),
      tailAxis: gl.getUniformLocation(prog, "uTailAxis"),
      tailSegLen: gl.getUniformLocation(prog, "uTailSegLen"),
      tailBellyBulge: gl.getUniformLocation(prog, "uTailBellyBulge"),
      torsoZones: gl.getUniformLocation(prog, "uTorsoZones"),
      deformMode: gl.getUniformLocation(prog, "uDeformMode"),
      deformParams: gl.getUniformLocation(prog, "uDeformParams"),
      softJiggle: gl.getUniformLocation(prog, "uSoftJiggle"),
      softJiggleAux: gl.getUniformLocation(prog, "uSoftJiggleAux"),
      pelvisSoft: gl.getUniformLocation(prog, "uPelvisSoft"),
      softImpulse: gl.getUniformLocation(prog, "uSoftImpulse"),
      tex: gl.getUniformLocation(prog, "uTex"),
      maskTex: gl.getUniformLocation(prog, "uMaskTex"),
      useMask: gl.getUniformLocation(prog, "uUseMask"),
      tint: gl.getUniformLocation(prog, "uTint"),
      intensity: gl.getUniformLocation(prog, "uIntensity"),
      opacity: gl.getUniformLocation(prog, "uOpacity"),
      isBloom: gl.getUniformLocation(prog, "uIsBloom"),
      blush: gl.getUniformLocation(prog, "uBlush"),
      blushCenterR: gl.getUniformLocation(prog, "uBlushCenterR"),
      blushCenterL: gl.getUniformLocation(prog, "uBlushCenterL"),
      blushRadius: gl.getUniformLocation(prog, "uBlushRadius"),
      blushMouthFadeY: gl.getUniformLocation(prog, "uBlushMouthFadeY"),
      texelSize: gl.getUniformLocation(prog, "uTexelSize"),
      suitPattern: gl.getUniformLocation(prog, "uSuitPattern"),
      patternBounds: gl.getUniformLocation(prog, "uPatternBounds"),
      groinPatternScale: gl.getUniformLocation(prog, "uGroinPatternScale"),
      hipSeamFeather: gl.getUniformLocation(prog, "uHipSeamFeather"),
      cableRootFade: gl.getUniformLocation(prog, "uCableRootFade"),
      rimColor: gl.getUniformLocation(prog, "uRimColor"),
      rimIntensity: gl.getUniformLocation(prog, "uRimIntensity"),
      rimRadius: gl.getUniformLocation(prog, "uRimRadius"),
      rimMaskTex: gl.getUniformLocation(prog, "uRimMaskTex"),
      useRimMask: gl.getUniformLocation(prog, "uUseRimMask"),
      useDamage: gl.getUniformLocation(prog, "uUseDamage"),
      damageTex: gl.getUniformLocation(prog, "uDamageTex"),
      hasInternalTex: gl.getUniformLocation(prog, "uHasInternalTex"),
      internalTex: gl.getUniformLocation(prog, "uInternalTex"),
    };
    this._staticUniformsDirty = true;
    this._bakeVao = gl.createVertexArray();
    this._bakeFbo = gl.createFramebuffer();
    this._initRimBakeProgram();
  }

  _ensureSuitBakeProgram() {
    if (this._bakeProgram || this._bakeUnsupported) return Boolean(this._bakeProgram);
    const gl = this.gl;
    try {
      const vs = this._compileShader(gl.VERTEX_SHADER, SUIT_BAKE_VERT_SRC);
      const fs = this._compileShader(gl.FRAGMENT_SHADER, SUIT_BAKE_FRAG_SRC);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        this._bakeUnsupported = true;
        return false;
      }
      this._bakeProgram = prog;
      this._bakeUniforms = {
        tex: gl.getUniformLocation(prog, "uTex"),
        texRect: gl.getUniformLocation(prog, "uTexRect"),
        texelSize: gl.getUniformLocation(prog, "uTexelSize"),
        suitSmooth: gl.getUniformLocation(prog, "uSuitSmooth"),
      };
      return true;
    } catch (_) {
      this._bakeProgram = null;
      this._bakeUnsupported = true;
      return false;
    }
  }

  _initRimBakeProgram() {
    const gl = this.gl;
    try {
      const vs = this._compileShader(gl.VERTEX_SHADER, SUIT_BAKE_VERT_SRC);
      const fs = this._compileShader(gl.FRAGMENT_SHADER, RIM_BAKE_FRAG_SRC);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        this._rimBakeUnsupported = true;
        return;
      }
      this._rimBakeProgram = prog;
      this._rimBakeUniforms = {
        tex: gl.getUniformLocation(prog, "uTex"),
        texelSize: gl.getUniformLocation(prog, "uTexelSize"),
        rimRadius: gl.getUniformLocation(prog, "uRimRadius"),
      };
    } catch (_) {
      this._rimBakeProgram = null;
      this._rimBakeUnsupported = true;
    }
  }

  _layerRimMeta(def) {
    const id = def.id;
    const canHaveRim =
      !def.emissive &&
      !def.clipMask &&
      id !== "eye_sclera_l" &&
      id !== "eye_sclera_r" &&
      id !== "jaw_lower" &&
      id !== "mouth_inner";
    const isFacePart =
      id === "head_base" ||
      id === "brow_l" ||
      id === "brow_r" ||
      id === "dorsal_fin" ||
      id === "horns";
    return {
      canHaveRim,
      rimScale: isFacePart ? 0.50 : 1.20,
      rimRadius: isFacePart ? 14.0 : 34.0,
    };
  }

  /** Pre-bake static 10-tap Ambient Rim factor into a compact 1/4-res R8 texture once at layer load. */
  _bakeLayerRimMask(srcTex, texRect, rimRadius) {
    if (this._rimBakeUnsupported || !this._rimBakeProgram || !this._bakeFbo || !srcTex) {
      return null;
    }
    const gl = this.gl;
    const rw = Math.max(1, Math.round(texRect[2]));
    const rh = Math.max(1, Math.round(texRect[3]));
    const mw = Math.max(4, Math.round(rw / 4));
    const mh = Math.max(4, Math.round(rh / 4));

    const maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mw, mh, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._bakeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
    if (!this._rimFboValidated) {
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteTexture(maskTex);
        this._rimBakeUnsupported = true;
        return null;
      }
      this._rimFboValidated = true;
    }

    gl.viewport(0, 0, mw, mh);
    gl.disable(gl.BLEND);
    gl.useProgram(this._rimBakeProgram);
    gl.bindVertexArray(this._bakeVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(this._rimBakeUniforms.tex, 0);
    gl.uniform2f(this._rimBakeUniforms.texelSize, 1.0 / rw, 1.0 / rh);
    gl.uniform1f(this._rimBakeUniforms.rimRadius, rimRadius);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.bindVertexArray(null);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.enable(gl.BLEND);
    gl.useProgram(this.program);
    return maskTex;
  }

  _disposeBakedTorso() {
    if (this._bakedTorsoTex) {
      this.gl.deleteTexture(this._bakedTorsoTex);
      this._bakedTorsoTex = null;
    }
    this._bakedTorsoW = 0;
    this._bakedTorsoH = 0;
    this._bakedTorsoSrcTex = null;
    this._bakedTorsoSmooth = -1;
  }

  /**
   * Ensure `torso_base` has an up-to-date offscreen FBO pre-baked texture for `uSuitSmooth`.
   * Reuses the existing GPU texture across slider adjustments when dimensions match.
   */
  _ensureTorsoSuitBake(layer) {
    if (
      this._bakeUnsupported ||
      !this.features.suitFinish ||
      !this._bakeFbo ||
      !layer ||
      layer.id !== "torso_base"
    ) {
      return null;
    }
    if (!this._ensureSuitBakeProgram()) return null;
    if (this.suitSmooth <= 0.001) {
      if (this._bakedTorsoTex) this._disposeBakedTorso();
      // Lazily generate mipmaps on the raw torso texture only if user dials Suit Soften down to 0%
      if (!layer.hasMipmap && layer.texture) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, layer.texture);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.bindTexture(gl.TEXTURE_2D, null);
        layer.hasMipmap = true;
      }
      return null;
    }
    if (
      this._bakedTorsoTex &&
      this._bakedTorsoSrcTex === layer.texture &&
      Math.abs(this._bakedTorsoSmooth - this.suitSmooth) < 0.001
    ) {
      return this._bakedTorsoTex;
    }

    const gl = this.gl;
    const tRect = layer.texRect || [0, 0, this.canvasWidth, this.canvasHeight];
    const bakeScale = this.assetsBaseUrl.startsWith("embedded://") ? 0.65 : 1.0;
    const w = Math.max(1, Math.round(tRect[2] * bakeScale));
    const h = Math.max(1, Math.round(tRect[3] * bakeScale));

    let outTex = this._bakedTorsoTex;
    let newlyAllocated = false;
    if (!outTex || this._bakedTorsoW !== w || this._bakedTorsoH !== h) {
      this._disposeBakedTorso();
      outTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, outTex);
      if (typeof gl.texStorage2D === "function") {
        const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
        gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      newlyAllocated = true;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this._bakeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
    if (newlyAllocated) {
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteTexture(outTex);
        this._bakeUnsupported = true;
        return null;
      }
    }

    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.useProgram(this._bakeProgram);
    gl.bindVertexArray(this._bakeVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, layer.texture);
    gl.uniform1i(this._bakeUniforms.tex, 0);
    gl.uniform4f(this._bakeUniforms.texRect, tRect[0], tRect[1], tRect[2], tRect[3]);
    gl.uniform2f(this._bakeUniforms.texelSize, 1.0 / tRect[2], 1.0 / tRect[3]);
    gl.uniform1f(this._bakeUniforms.suitSmooth, this.suitSmooth);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.bindVertexArray(null);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    gl.bindTexture(gl.TEXTURE_2D, outTex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);

    // Restore main canvas viewport & state
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.enable(gl.BLEND);
    gl.useProgram(this.program);

    this._bakedTorsoTex = outTex;
    this._bakedTorsoW = w;
    this._bakedTorsoH = h;
    this._bakedTorsoSrcTex = layer.texture;
    this._bakedTorsoSmooth = this.suitSmooth;
    return outTex;
  }

  setAmbientRimColor(r, g, b, strength = null) {
    this.rimColorTarget[0] = Math.max(0, Math.min(1, Number(r) || 0));
    this.rimColorTarget[1] = Math.max(0, Math.min(1, Number(g) || 0));
    this.rimColorTarget[2] = Math.max(0, Math.min(1, Number(b) || 0));
    if (strength !== null && strength !== undefined && !Number.isNaN(Number(strength))) {
      this.rimStrengthTarget = Math.max(0, Math.min(1, Number(strength)));
    }
  }

  _computeDesiredCropRect(def) {
    if (Array.isArray(def.cropRect) && def.cropRect.length === 4) {
      return def.cropRect;
    }
    const bb = def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
    const id = def.id || "";
    const noRim =
      Boolean(def.emissive) ||
      Boolean(def.clipMask) ||
      id === "eye_sclera_l" ||
      id === "eye_sclera_r" ||
      id === "jaw_lower" ||
      id === "mouth_inner";
    const isFace =
      id === "head_base" ||
      id === "brow_l" ||
      id === "brow_r" ||
      id === "dorsal_fin" ||
      id === "horns";
    const pad = noRim ? 16 : isFace ? 18 : 36;
    const rx0 = Math.max(0, Math.floor(bb[0]) - pad);
    const ry0 = Math.max(0, Math.floor(bb[1]) - pad);
    const rx1 = Math.min(this.canvasWidth, Math.ceil(bb[2]) + 1 + pad);
    const ry1 = Math.min(this.canvasHeight, Math.ceil(bb[3]) + 1 + pad);
    return [rx0, ry0, Math.max(1, rx1 - rx0), Math.max(1, ry1 - ry0)];
  }

  _releaseScratchCanvas() {
    if (this._scratchCanvas) {
      this._scratchCanvas.width = 1;
      this._scratchCanvas.height = 1;
    }
  }

  async _loadLayerAsset(def, relFile, forceReload = false, prefetchedBlobPromise = null) {
    const cacheKey = `${def.id}::${relFile}`;
    if (!forceReload && this._layerAssetCache.has(cacheKey)) {
      return this._layerAssetCache.get(cacheKey);
    }
    const isDirectUrl =
      relFile.startsWith("/") ||
      relFile.startsWith("http://") ||
      relFile.startsWith("https://") ||
      (relFile.startsWith("skin://") || relFile.startsWith("embedded://")) ||
      relFile.startsWith("data:") ||
      relFile.startsWith("blob:");
    const url = isDirectUrl ? relFile : this.assetsBaseUrl + relFile;
    const desiredRect = this._computeDesiredCropRect(def);
    const decoded = await this._loadImageSource(url, desiredRect, prefetchedBlobPromise);
    try {
      const { source, texRect } = decoded;
      const isMaskLayer = this.manifest.layers.some((l) => l.clipMask === def.id);
      const isBakedTorsoSource =
        def.id === "torso_base" &&
        this.features.suitFinish &&
        !this._bakeUnsupported &&
        this.suitSmooth > 0.001;
      const needMipmap =
        !isMaskLayer &&
        !isBakedTorsoSource &&
        (Boolean(def.mesh?.softMuscle) || Math.max(texRect[2], texRect[3]) >= 160);
      const texture = this._createTexture(source, needMipmap, isBakedTorsoSource);
      const rimMeta = this._layerRimMeta(def);
      const rimMaskTex = rimMeta.canHaveRim
        ? this._bakeLayerRimMask(texture, texRect, rimMeta.rimRadius)
        : null;
      const sampleMap = this._buildLayerSampleMap(source, texRect, Boolean(def.mesh?.softMuscle));
      const mesh = this._createGridMesh(
        def.bbox,
        def.mesh?.cols || 2,
        def.mesh?.rows || 2,
        def.mesh?.softMuscle ? sampleMap : null,
        def.id,
        texRect
      );
      const asset = {
        file: relFile,
        texture,
        rimMaskTex,
        hasMipmap: needMipmap,
        sampleMap,
        mesh,
        texRect,
      };
      const oldCached = this._layerAssetCache.get(cacheKey);
      this._layerAssetCache.set(cacheKey, asset);
      if (oldCached && oldCached.texture !== texture) {
        const stillBound = this.layers.some((l) => l.texture === oldCached.texture);
        if (!stillBound) {
          this._disposeAsset(oldCached);
        }
      }
      return asset;
    } finally {
      if (decoded.close) decoded.close();
    }
  }

  _disposeAllCharacterResources() {
    this._internalReqId++;
    this._disposeBakedTorso();
    this._disposeDanglingAssets();
    this._torsoLayer = null;
    this._cachedFootSoles = null;
    if (this.destruction && typeof this.destruction.disposeSurfaces === "function") {
      this.destruction.disposeSurfaces();
    }
    const disposedTextures = new Set();
    for (const asset of this._layerAssetCache.values()) {
      if (asset?.texture) disposedTextures.add(asset.texture);
      this._disposeAsset(asset);
    }
    this._layerAssetCache.clear();
    for (const layer of this.layers) {
      if (layer?.baseInternalTexture) {
        this.gl.deleteTexture(layer.baseInternalTexture);
        layer.baseInternalTexture = null;
      }
      if (layer?.internalTexture) {
        layer.internalTexture = null;
      }
      if (layer) {
        layer.baseInternalSampleMap = null;
        layer.internalSampleMap = null;
      }
      if (layer?.poseAssets) {
        for (const pa of layer.poseAssets.values()) {
          if (pa?.internalTexture) this.gl.deleteTexture(pa.internalTexture);
          this._disposeAsset(pa);
        }
        layer.poseAssets.clear();
      }
      if (layer) {
        layer.activeInternalFile = null;
        layer.activePose = "normal";
        layer.zOverride = null;
      }
      const baseTex = layer?.basePoseAsset?.texture || layer?.texture;
      if (baseTex && !disposedTextures.has(baseTex)) {
        const src = layer.basePoseAsset || layer;
        this._disposeAsset({
          texture: src.texture,
          rimMaskTex: src.rimMaskTex,
          mesh: src.mesh,
        });
      }
    }
    this.layers = [];
    this._renderLayers = [];
    this.layerMap.clear();
    this.evalOrder = [];
    this._layerInternalPromises.clear();
    this._guardInternalPromises.clear();
    this._guardPosesPromise = null;
    this._danglingLoadPromise = null;
    if (this.vfx?.clear) this.vfx.clear();
  }

  _rebuildRenderOrder() {
    this._renderLayers = [...this.layers].sort((a, b) => {
      const za = a.zOverride !== null && a.zOverride !== undefined ? a.zOverride : a.def.z;
      const zb = b.zOverride !== null && b.zOverride !== undefined ? b.zOverride : b.def.z;
      return za - zb;
    });
  }

  hasLayerPose(layerId, poseName) {
    if (poseName === "normal") return true;
    const layer = this.layerMap.get(layerId);
    return Boolean(layer && layer.poseAssets && layer.poseAssets.has(poseName));
  }

  /**
   * Instant zero-allocation swap between a layer's base (`"normal"`) asset and a pre-loaded
   * alternate pose (e.g. `"guard_high"`, `"guard_middle"`, `"guard_low"`), updating Z-order
   * so raised guard forearms render and hit-test cleanly in front of the head and chest.
   */
  setLayerPose(layerId, poseName = "normal") {
    const layer = this.layerMap.get(layerId);
    if (!layer) return false;
    const targetPose = poseName && poseName !== "normal" && layer.poseAssets?.has(poseName)
      ? poseName
      : "normal";
    if (layer.activePose === targetPose) return false;

    const prevZ = layer.zOverride;
    if (targetPose === "normal") {
      const base = layer.basePoseAsset;
      layer.texture = base.texture;
      layer.rimMaskTex = base.rimMaskTex || null;
      layer.hasMipmap = Boolean(base.hasMipmap);
      layer.texRect = base.texRect;
      layer.invTexW = 1.0 / (base.texRect ? base.texRect[2] : this.canvasWidth);
      layer.invTexH = 1.0 / (base.texRect ? base.texRect[3] : this.canvasHeight);
      layer.mesh = base.mesh;
      layer.sampleMap = base.sampleMap;
      layer.activeBbox = base.bbox || layer.def.bbox;
      layer.internalTexture = layer.baseInternalTexture || null;
      layer.internalSampleMap = layer.baseInternalSampleMap || null;
      layer.activePose = "normal";
      layer.zOverride = null;
    } else {
      const pa = layer.poseAssets.get(targetPose);
      layer.texture = pa.texture;
      layer.rimMaskTex = pa.rimMaskTex || null;
      layer.hasMipmap = Boolean(pa.hasMipmap);
      layer.texRect = pa.texRect;
      layer.invTexW = 1.0 / (pa.texRect ? pa.texRect[2] : this.canvasWidth);
      layer.invTexH = 1.0 / (pa.texRect ? pa.texRect[3] : this.canvasHeight);
      layer.mesh = pa.mesh;
      layer.sampleMap = pa.sampleMap;
      layer.activeBbox = pa.bbox || layer.def.bbox;
      layer.internalTexture = pa.internalTexture || null;
      layer.internalSampleMap = pa.internalSampleMap || null;
      layer.activePose = targetPose;
      layer.zOverride = typeof pa.zOverride === "number" ? pa.zOverride : 120;
    }

    if (prevZ !== layer.zOverride) {
      this._rebuildRenderOrder();
    }
    return true;
  }

  _resolveInternalFileForLayer(layer, variantSpec) {
    const extOverride = variantSpec?.internalLayers?.[layer.id];
    if (typeof extOverride === "string" && extOverride.length > 0) {
      return extOverride;
    }
    return typeof layer.def?.internalFile === "string" && layer.def.internalFile.length > 0
      ? layer.def.internalFile
      : null;
  }

  _disposeDanglingAssets() {
    const gl = this.gl;
    for (const asset of this._danglingAssets.values()) {
      if (asset?.texture) gl.deleteTexture(asset.texture);
    }
    this._danglingAssets.clear();
    if (this._danglingStripMesh) {
      if (this._danglingStripMesh.vbo) gl.deleteBuffer(this._danglingStripMesh.vbo);
      if (this._danglingStripMesh.ibo) gl.deleteBuffer(this._danglingStripMesh.ibo);
      if (this._danglingStripMesh.vao) gl.deleteVertexArray(this._danglingStripMesh.vao);
      this._danglingStripMesh = null;
    }
  }

  _ensureDanglingStripMesh() {
    if (this._danglingStripMesh) return this._danglingStripMesh;
    const gl = this.gl;
    const cols = 4;
    const rows = 14;
    const baseW = 160.0;
    const baseH = 320.0;
    const verts = [];
    for (let r = 0; r <= rows; r++) {
      const fy = r / rows;
      const py = baseH * fy;
      for (let c = 0; c <= cols; c++) {
        const fx = c / cols;
        const px = (fx - 0.5) * baseW;
        verts.push(px, py, fx, fy, fx, fy, 0.0);
      }
    }
    const indices = [];
    const stride = cols + 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i0 = r * stride + c;
        const i1 = i0 + 1;
        const i2 = i0 + stride;
        const i3 = i2 + 1;
        indices.push(i0, i1, i2, i1, i3, i2);
      }
    }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    const floatStride = 7 * 4;
    gl.enableVertexAttribArray(this.attribs.localPos);
    gl.vertexAttribPointer(this.attribs.localPos, 2, gl.FLOAT, false, floatStride, 0);
    gl.enableVertexAttribArray(this.attribs.texCoord);
    gl.vertexAttribPointer(this.attribs.texCoord, 2, gl.FLOAT, false, floatStride, 2 * 4);
    gl.enableVertexAttribArray(this.attribs.bboxFrac);
    gl.vertexAttribPointer(this.attribs.bboxFrac, 2, gl.FLOAT, false, floatStride, 4 * 4);
    if (this.attribs.softWeight >= 0) {
      gl.enableVertexAttribArray(this.attribs.softWeight);
      gl.vertexAttribPointer(this.attribs.softWeight, 1, gl.FLOAT, false, floatStride, 6 * 4);
    }
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this._danglingStripMesh = { vao, vbo, ibo, count: indices.length, baseW, baseH };
    return this._danglingStripMesh;
  }

  _resolveAssetUrl(relFile) {
    if (
      relFile.startsWith("/") ||
      relFile.startsWith("http://") ||
      relFile.startsWith("https://") ||
      (relFile.startsWith("skin://") || relFile.startsWith("embedded://")) ||
      relFile.startsWith("data:") ||
      relFile.startsWith("blob:")
    ) {
      return relFile;
    }
    return this.assetsBaseUrl + relFile;
  }

  /**
   * Unload all damage-triggered GPU resources (internal anatomy textures, guard-pose internal textures,
   * and severed-socket dangling wire/hose textures) on Repair All while keeping guard exterior poses ready.
   */
  disposeDamagedInternals() {
    this._damagedReqId++;
    this._layerInternalPromises.clear();
    this._guardInternalPromises.clear();
    this._danglingLoadPromise = null;
    this._disposeDanglingAssets();
    const gl = this.gl;
    for (const layer of this.layers) {
      if (!layer) continue;
      if (layer.baseInternalTexture) {
        gl.deleteTexture(layer.baseInternalTexture);
        layer.baseInternalTexture = null;
      }
      layer.baseInternalSampleMap = null;
      layer.internalTexture = null;
      layer.internalSampleMap = null;
      layer.activeInternalFile = null;
      if (layer.poseAssets && layer.poseAssets.size > 0) {
        for (const pa of layer.poseAssets.values()) {
          if (pa?.internalTexture) {
            gl.deleteTexture(pa.internalTexture);
          }
          if (pa) {
            pa.internalTexture = null;
            pa.internalSampleMap = null;
          }
        }
      }
    }
  }

  /**
   * Unload guard pose exterior (and any attached guard internal) GPU assets when Auto Guard or Destruction is turned OFF.
   */
  disposeGuardPoses() {
    this._guardReqId++;
    this._guardPosesPromise = null;
    this._guardInternalPromises.clear();
    const gl = this.gl;
    for (const layer of this.layers) {
      if (!layer) continue;
      if (layer.activePose !== "normal") {
        this.setLayerPose(layer.id, "normal");
      }
      if (layer.poseAssets && layer.poseAssets.size > 0) {
        for (const pa of layer.poseAssets.values()) {
          if (pa?.internalTexture) {
            gl.deleteTexture(pa.internalTexture);
          }
          this._disposeAsset(pa);
        }
        layer.poseAssets.clear();
      }
    }
  }

  disposeInternalTextures() {
    this._internalReqId++;
    this.disposeDamagedInternals();
    this.disposeGuardPoses();
  }

  /**
   * On-demand loader for a single layer's base internal anatomy texture (0.75x staged, no mipmaps -> -58% VRAM).
   * Triggered on first damage hit to that layer so undamaged parts consume 0 MB VRAM.
   */
  ensureLayerInternalLoaded(layerId, forceReload = false) {
    if (!this.destruction?.enabled || !this.manifest || !layerId) return Promise.resolve(false);
    const layer = this.layerMap.get(layerId);
    if (!layer) return Promise.resolve(false);
    const spec = this.getVariants()[this.currentVariant] || {};
    const targetFile = this._resolveInternalFileForLayer(layer, spec);
    if (!targetFile) {
      if (layer.baseInternalTexture) {
        this.gl.deleteTexture(layer.baseInternalTexture);
        layer.baseInternalTexture = null;
      }
      layer.baseInternalSampleMap = null;
      if (layer.activePose === "normal") {
        layer.internalTexture = null;
        layer.internalSampleMap = null;
      }
      layer.activeInternalFile = null;
      return Promise.resolve(false);
    }
    if (!forceReload && layer.baseInternalTexture && layer.activeInternalFile === targetFile) {
      return Promise.resolve(true);
    }
    if (!forceReload && this._layerInternalPromises.has(layerId)) {
      return this._layerInternalPromises.get(layerId);
    }

    const reqId = this._internalReqId;
    const dmgReqId = this._damagedReqId;
    const url = this._resolveAssetUrl(targetFile);
    const desiredRect = layer.basePoseAsset?.texRect || layer.texRect || this._computeDesiredCropRect(layer.def);

    const job = (async () => {
      try {
        // `allowScaledCrop = true` maps 0.75x staged internal textures cleanly onto canonical `desiredRect`
        const decoded = await this._loadImageSource(url, desiredRect, null, true);
        try {
          if (reqId !== this._internalReqId || dmgReqId !== this._damagedReqId || !this.destruction?.enabled) {
            return false;
          }
          // Skip mipmaps on recessed internal anatomy textures (-25% VRAM, crisp behind breach openings)
          const tex = this._createTexture(decoded.source, false);
          const intSampleMap = this._buildLayerSampleMap(decoded.source, decoded.texRect, false);
          if (layer.baseInternalTexture) {
            this.gl.deleteTexture(layer.baseInternalTexture);
          }
          layer.baseInternalTexture = tex;
          layer.baseInternalSampleMap = intSampleMap;
          layer.activeInternalFile = targetFile;
          if (layer.activePose === "normal") {
            layer.internalTexture = tex;
            layer.internalSampleMap = intSampleMap;
          }
          return true;
        } finally {
          if (decoded.close) decoded.close();
        }
      } catch (err) {
        console.warn("[Engine] Optional internal layer '%s' failed to load:", layer.id, err);
        return false;
      } finally {
        if (this._layerInternalPromises.get(layerId) === job) {
          this._layerInternalPromises.delete(layerId);
        }
        this._releaseScratchCanvas();
      }
    })();

    this._layerInternalPromises.set(layerId, job);
    return job;
  }

  /**
   * On-demand loader for dedicated L/R guard-pose exterior textures ONLY (preserving native L/R shading).
   * Guard internal anatomy textures stay unloaded (0 MB) until an arm actually takes damage.
   */
  ensureGuardPosesLoaded(forceReload = false) {
    if (!this.destruction?.enabled || !this.manifest || this.layers.length === 0) {
      return Promise.resolve(false);
    }
    if (!forceReload && this._guardPosesPromise) {
      return this._guardPosesPromise;
    }

    const reqId = this._internalReqId;
    const guardReqId = ++this._guardReqId;

    const job = (async () => {
      try {
        for (const layer of this.layers) {
          if (reqId !== this._internalReqId || guardReqId !== this._guardReqId || !this.destruction?.enabled) {
            return false;
          }
          const posesDef = layer.def?.poses;
          if (!posesDef || typeof posesDef !== "object") continue;
          for (const [poseName, poseSpec] of Object.entries(posesDef)) {
            if (reqId !== this._internalReqId || guardReqId !== this._guardReqId || !this.destruction?.enabled) {
              return false;
            }
            if (!poseSpec?.file) continue;
            if (!forceReload && layer.poseAssets.has(poseName)) continue;

            const url = this._resolveAssetUrl(poseSpec.file);
            const poseDefProxy = {
              ...layer.def,
              bbox: poseSpec.bbox || layer.def.bbox,
              cropRect: poseSpec.cropRect || null,
            };
            const desiredRect = this._computeDesiredCropRect(poseDefProxy);
            try {
              const decoded = await this._loadImageSource(url, desiredRect);
              try {
                if (reqId !== this._internalReqId || guardReqId !== this._guardReqId || !this.destruction?.enabled) {
                  return false;
                }
                const { source, texRect } = decoded;
                const texture = this._createTexture(source, true);
                const rimMeta = this._layerRimMeta(layer.def);
                const rimMaskTex = rimMeta.canHaveRim
                  ? this._bakeLayerRimMask(texture, texRect, rimMeta.rimRadius)
                  : null;
                const sampleMap = this._buildLayerSampleMap(source, texRect, Boolean(layer.def.mesh?.softMuscle));
                const mesh = this._createGridMesh(
                  poseDefProxy.bbox,
                  Math.max(8, layer.def.mesh?.cols || 8),
                  Math.max(12, layer.def.mesh?.rows || 12),
                  layer.def.mesh?.softMuscle ? sampleMap : null,
                  layer.id,
                  texRect
                );
                const oldPa = layer.poseAssets.get(poseName);
                const newPa = {
                  file: poseSpec.file,
                  texture,
                  rimMaskTex,
                  hasMipmap: true,
                  sampleMap,
                  mesh,
                  texRect,
                  bbox: poseDefProxy.bbox,
                  zOverride: typeof poseSpec.zOverride === "number" ? poseSpec.zOverride : 120,
                  internalTexture: oldPa?.internalTexture && !forceReload ? oldPa.internalTexture : null,
                  internalSampleMap: oldPa?.internalSampleMap && !forceReload ? oldPa.internalSampleMap : null,
                };
                layer.poseAssets.set(poseName, newPa);
                if (layer.activePose === poseName) {
                  layer.texture = newPa.texture;
                  layer.rimMaskTex = newPa.rimMaskTex || null;
                  layer.hasMipmap = Boolean(newPa.hasMipmap);
                  layer.texRect = newPa.texRect;
                  layer.invTexW = 1.0 / (newPa.texRect ? newPa.texRect[2] : this.canvasWidth);
                  layer.invTexH = 1.0 / (newPa.texRect ? newPa.texRect[3] : this.canvasHeight);
                  layer.mesh = newPa.mesh;
                  layer.sampleMap = newPa.sampleMap;
                  layer.activeBbox = newPa.bbox || layer.def.bbox;
                  layer.internalTexture = newPa.internalTexture || null;
                  layer.internalSampleMap = newPa.internalSampleMap || null;
                }
                if (oldPa) {
                  if (oldPa.internalTexture && oldPa.internalTexture !== newPa.internalTexture) {
                    this.gl.deleteTexture(oldPa.internalTexture);
                  }
                  this._disposeAsset(oldPa);
                }
              } finally {
                if (decoded.close) decoded.close();
              }
            } catch (err) {
              console.warn("[Engine] Optional guard pose '%s:%s' failed to load:", layer.id, poseName, err);
            }
          }
        }
        return true;
      } finally {
        if (this._guardPosesPromise === job) {
          this._guardPosesPromise = null;
        }
        this._releaseScratchCanvas();
      }
    })();

    this._guardPosesPromise = job;
    return job;
  }

  /**
   * On-demand loader for a specific arm & guard pose's internal anatomy texture (0.75x staged, no mipmaps).
   * Loaded only when that arm actually takes damage in or switches into that guard pose.
   */
  ensureArmGuardInternalLoaded(layerId, poseName, forceReload = false) {
    if (!this.destruction?.enabled || !layerId || !poseName || poseName === "normal") return Promise.resolve(false);
    const layer = this.layerMap.get(layerId);
    const pa = layer?.poseAssets?.get(poseName);
    if (!pa) return Promise.resolve(false);
    if (!forceReload && pa.internalTexture) return Promise.resolve(true);

    const key = `${layerId}:${poseName}`;
    if (!forceReload && this._guardInternalPromises.has(key)) {
      return this._guardInternalPromises.get(key);
    }

    const poseSpec = layer.def?.poses?.[poseName];
    if (!poseSpec?.internalFile) return Promise.resolve(false);
    const reqId = this._internalReqId;
    const dmgReqId = this._damagedReqId;
    const guardReqId = this._guardReqId;
    const url = this._resolveAssetUrl(poseSpec.internalFile);

    const job = (async () => {
      try {
        const piDecoded = await this._loadImageSource(url, pa.texRect, null, true);
        try {
          if (
            reqId !== this._internalReqId ||
            dmgReqId !== this._damagedReqId ||
            guardReqId !== this._guardReqId ||
            !this.destruction?.enabled
          ) {
            return false;
          }
          const curPa = layer.poseAssets.get(poseName);
          if (!curPa) return false;
          const tex = this._createTexture(piDecoded.source, false);
          const sm = this._buildLayerSampleMap(piDecoded.source, piDecoded.texRect, false);
          if (curPa.internalTexture) {
            this.gl.deleteTexture(curPa.internalTexture);
          }
          curPa.internalTexture = tex;
          curPa.internalSampleMap = sm;
          if (layer.activePose === poseName) {
            layer.internalTexture = tex;
            layer.internalSampleMap = sm;
          }
          return true;
        } finally {
          if (piDecoded.close) piDecoded.close();
        }
      } catch (err) {
        console.warn("[Engine] Optional guard pose internal '%s:%s' failed to load:", layerId, poseName, err);
        return false;
      } finally {
        if (this._guardInternalPromises.get(key) === job) {
          this._guardInternalPromises.delete(key);
        }
        this._releaseScratchCanvas();
      }
    })();

    this._guardInternalPromises.set(key, job);
    return job;
  }

  /**
   * On-demand loader for compact severed-socket dangling wire/hose textures (no mipmaps, ~0.71 MB total).
   * Loaded only when the first peripheral part is actually severed and unloaded on Repair All.
   */
  ensureDanglingAssetsLoaded(forceReload = false) {
    if (!this.destruction?.enabled || !this.manifest) return Promise.resolve(false);
    const danglingCfg = this.manifest?.rigConfig?.destruction?.danglingAssets;
    if (!danglingCfg || typeof danglingCfg !== "object") return Promise.resolve(false);
    if (!forceReload && this._danglingLoadPromise) return this._danglingLoadPromise;
    if (!forceReload && this._danglingAssets.size >= Object.keys(danglingCfg).length && this._danglingStripMesh) {
      return Promise.resolve(true);
    }

    const reqId = this._internalReqId;
    const dmgReqId = this._damagedReqId;

    const job = (async () => {
      try {
        this._ensureDanglingStripMesh();
        for (const [assetId, dSpec] of Object.entries(danglingCfg)) {
          if (reqId !== this._internalReqId || dmgReqId !== this._damagedReqId || !this.destruction?.enabled) {
            return false;
          }
          if (!dSpec?.file) continue;
          if (!forceReload && this._danglingAssets.has(assetId)) continue;
          const url = this._resolveAssetUrl(dSpec.file);
          const desiredDanglingRect = [0, 0, Number(dSpec.width) || 160, Number(dSpec.height) || 320];
          try {
            const decoded = await this._loadImageSource(url, desiredDanglingRect, null, true);
            try {
              if (reqId !== this._internalReqId || dmgReqId !== this._damagedReqId || !this.destruction?.enabled) {
                return false;
              }
              // Staged at 0.5x + trilinear mipmaps (~0.24 MB total VRAM, -66% vs unscaled) so thin
              // dangling wires stay smooth without shimmering at compact 500x700 window sizes.
              const tex = this._createTexture(decoded.source, true);
              const oldAsset = this._danglingAssets.get(assetId);
              if (oldAsset?.texture) this.gl.deleteTexture(oldAsset.texture);
              this._danglingAssets.set(assetId, {
                texture: tex,
                width: Number(dSpec.width) || decoded.source.width || 160,
                height: Number(dSpec.height) || decoded.source.height || 320,
              });
            } finally {
              if (decoded.close) decoded.close();
            }
          } catch (err) {
            console.warn("[Engine] Optional dangling asset '%s' failed to load:", assetId, err);
          }
        }
        return true;
      } finally {
        if (this._danglingLoadPromise === job) {
          this._danglingLoadPromise = null;
        }
        this._releaseScratchCanvas();
      }
    })();

    this._danglingLoadPromise = job;
    return job;
  }

  /**
   * Synchronize active Destruction Mode GPU resources on character load or variant/skin change:
   * loads shared guard exteriors only when Auto Guard is ON, and refreshes ONLY already-damaged
   * layers' internal anatomy textures so undamaged parts remain 0 MB VRAM.
   */
  async ensureInternalTexturesLoaded(forceReload = false) {
    if (!this.destruction?.enabled || !this.manifest || this.layers.length === 0) return;
    if (this.destruction.autoGuard !== false) {
      await this.ensureGuardPosesLoaded(forceReload);
    }
    for (const layer of this.layers) {
      const hasSurface = Boolean(this.destruction?.hasLayerSurface?.(layer.id));
      if (layer.baseInternalTexture || (forceReload && hasSurface)) {
        await this.ensureLayerInternalLoaded(layer.id, forceReload);
      }
    }
  }

  setDestructionController(ctrl) {
    this.destruction = ctrl || null;
  }

  async loadManifest(manifestUrl, assetsBaseUrl = "../assets/") {
    this._variantReqId++;
    this._bakeUnsupported = false;
    this._disposeAllCharacterResources();
    this.assetsBaseUrl = assetsBaseUrl;
    if (manifestUrl && typeof manifestUrl === "object") {
      this.manifest = manifestUrl;
    } else {
      const res = await fetch(manifestUrl);
      if (!res.ok) throw new Error(`Failed to fetch manifest: ${res.status}`);
      this.manifest = await res.json();
    }
    this.canvasWidth = this.manifest.canvas.width;
    this.canvasHeight = this.manifest.canvas.height;
    this.currentVariant = this.manifest.defaultVariant || "standard";
    this._baseVariants = { ...(this.manifest.variants || { standard: { label: "standard", layers: {} } }) };
    this._externalVariants = {};

    const feat = this.manifest.rigConfig?.features || {};
    this.features = {
      hipSeamFeather: feat.hipSeamFeather !== false,
      suitFinish: feat.suitFinish !== false,
      softMuscle: feat.softMuscle !== false,
      vfxTheme: feat.vfxTheme || "shark",
    };
    const tailCfg = this.manifest.rigConfig?.tail || {};
    this.tailAxis = Array.isArray(tailCfg.axis) && tailCfg.axis.length === 2
      ? [Number(tailCfg.axis[0]) || 0.921728, Number(tailCfg.axis[1]) || 0.387837]
      : [0.921728, 0.387837];
    this.tailSegLen = typeof tailCfg.segLength === "number" ? tailCfg.segLength : 280.0;
    const tb = tailCfg.bellyBulge;
    this.tailBellyBulge = tb && Number(tb.px) > 0
      ? [
          Number(tb.px) || 0.0,
          Number(tb.centerX) || 0.58,
          Math.max(0.05, Number(tb.radiusX) || 0.30),
          Number(tb.startY) || 0.70,
        ]
      : [0.0, 0.5, 0.25, 0.7];
    const tz = this.manifest.rigConfig?.torsoSoftZones;
    this.torsoZones =
      Array.isArray(tz) && tz.length === 4
        ? [Number(tz[0]), Number(tz[1]), Number(tz[2]), Number(tz[3])]
        : [0.18, 0.30, 0.62, 0.38];
    this.legExtendPx = Number(this.manifest.rigConfig?.legExtendPx) || 0.0;

    const headDef = (this.manifest.layers || []).find((l) => l.id === "head_base");
    this.headPivotPx = headDef?.pivot
      ? [headDef.pivot[0] * this.canvasWidth, headDef.pivot[1] * this.canvasHeight]
      : [this.canvasWidth * 0.5, this.canvasHeight * 0.1648];

    const blush = this.manifest.rigConfig?.blush;
    this.blushCfg = {
      rightCenter: blush?.rightCenter || [784.0, 298.0],
      leftCenter: blush?.leftCenter || [968.0, 298.0],
      radius: blush?.radius || [40.0, 21.0],
      mouthFadeY: blush?.mouthFadeY || [324.0, 304.0],
    };
    this._staticUniformsDirty = true;
    if (this.vfx?.setConfig) {
      this.vfx.setConfig(this.manifest.rigConfig?.vfx || {}, {
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        theme: this.features.vfxTheme,
      });
    }

    // Set initial camera from preset 'full'
    if (this.manifest.cameraPresets?.full) {
      const p = this.manifest.cameraPresets.full;
      this.camera = { centerX: p.centerX, centerY: p.centerY, zoom: p.zoom };
      this.cameraTarget = { ...this.camera };
    }

    // Pipeline 1-ahead compressed PNG blob fetches while decoding sequentially (max 1 live ImageBitmap)
    const clipMaskTargets = new Set(
      (this.manifest.layers || []).map((l) => l.clipMask).filter(Boolean)
    );
    const sorted = [...this.manifest.layers].sort((a, b) => a.z - b.z);
    const canPrefetchBlob = typeof createImageBitmap === "function" && typeof fetch === "function";
    const startBlobPrefetch = (relFile) => {
      if (!canPrefetchBlob || !relFile || (relFile.startsWith("skin://") || relFile.startsWith("embedded://")) || this.assetsBaseUrl.startsWith("embedded://") || relFile.startsWith("embedded://")) return null;
      const isDirect =
        relFile.startsWith("/") ||
        relFile.startsWith("http://") ||
        relFile.startsWith("https://") ||
        relFile.startsWith("data:") ||
        relFile.startsWith("blob:");
      const url = isDirect ? relFile : this.assetsBaseUrl + relFile;
      return fetch(url)
        .then((r) => (r.ok ? r.blob() : null))
        .catch(() => null);
    };
    const loadedLayers = [];
    let nextBlobPromise = sorted.length > 0 ? startBlobPrefetch(sorted[0].file) : null;
    for (let i = 0; i < sorted.length; i++) {
      const def = sorted[i];
      const curBlobPromise = nextBlobPromise;
      nextBlobPromise = i + 1 < sorted.length ? startBlobPrefetch(sorted[i + 1].file) : null;
      const asset = await this._loadLayerAsset(def, def.file, false, curBlobPromise);
      const rimMeta = this._layerRimMeta(def);
      const tRect = asset.texRect;
      loadedLayers.push({
        def,
        id: def.id,
        parentId: def.parent,
        parent: null,
        clipMaskId: def.clipMask || null,
        clipMaskLayer: null,
        isClipMask: clipMaskTargets.has(def.id),
        isTorso: def.id === "torso_base",
        emissive: !!def.emissive,
        canHaveRim: rimMeta.canHaveRim,
        rimScale: rimMeta.rimScale,
        rimRadius: rimMeta.rimRadius,
        hasSuitPattern: this.features.suitFinish && Boolean(def.mesh?.softMuscle),
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        pivotPx: [def.pivot[0] * this.canvasWidth, def.pivot[1] * this.canvasHeight],
        deformMode: DEFORM_MODE_MAP[def.mesh?.mode || "rigid"] ?? 0,
        patternBounds: def.mesh?.softMuscle && this.features.suitFinish ? this._computeLayerPatternBounds(def) : null,
        activeFile: asset.file,
        texture: asset.texture,
        internalTexture: null,
        baseInternalTexture: null,
        internalSampleMap: null,
        baseInternalSampleMap: null,
        activeInternalFile: null,
        rimMaskTex: asset.rimMaskTex || null,
        hasMipmap: Boolean(asset.hasMipmap),
        texRect: tRect,
        invTexW: 1.0 / (tRect ? tRect[2] : this.canvasWidth),
        invTexH: 1.0 / (tRect ? tRect[3] : this.canvasHeight),
        mesh: asset.mesh,
        sampleMap: asset.sampleMap,
        activeBbox: def.bbox,
        activePose: "normal",
        zOverride: null,
        poseAssets: new Map(),
        basePoseAsset: {
          file: asset.file,
          texture: asset.texture,
          rimMaskTex: asset.rimMaskTex || null,
          hasMipmap: Boolean(asset.hasMipmap),
          texRect: tRect,
          mesh: asset.mesh,
          sampleMap: asset.sampleMap,
          bbox: def.bbox,
        },
        // Dynamic pose written each frame by RigController
        pose: {
          tx: 0,
          ty: 0,
          rot: 0,
          sx: 1,
          sy: 1,
          opacity: 1,
          tint: [1, 1, 1],
          intensity: 1,
          bloom: 0,
          blush: 0,
          deformParams: [0, 0, 0, 0],
          softJiggle: [0, 0, 0, 0],
          softJiggleAux: [0, 0, 0, 0],
          pelvisSoft: [0, 0],
          softImpulse: [0, 0, 0.5, 0.5],
        },
        worldMat: mat3Identity(),
        invWorldMat: mat3Identity(),
        _invDirty: true,
      });
    }
    this._releaseScratchCanvas();

    this.layers = loadedLayers;
    this._rebuildRenderOrder();
    this.layerMap.clear();
    for (const layer of this.layers) {
      this.layerMap.set(layer.id, layer);
    }
    for (const layer of this.layers) {
      layer.parent = layer.parentId ? this.layerMap.get(layer.parentId) || null : null;
      layer.clipMaskLayer = layer.clipMaskId ? this.layerMap.get(layer.clipMaskId) || null : null;
    }
    this._torsoLayer = this.layerMap.get("torso_base") || null;

    // Topological hierarchy order for world matrix evaluation
    this.evalOrder = this._buildEvalOrder();
    if (this.destruction && typeof this.destruction.onCharacterLoaded === "function") {
      this.destruction.onCharacterLoaded();
    }
    if (this.destruction?.enabled) {
      this.ensureInternalTexturesLoaded();
    }
    return this.manifest;
  }

  getVariants() {
    return {
      ...(this._baseVariants || this.manifest?.variants || { standard: { label: "standard", layers: {} } }),
      ...(this._externalVariants || {}),
    };
  }

  _disposeAsset(asset) {
    if (!asset) return;
    const gl = this.gl;
    if (asset.texture) gl.deleteTexture(asset.texture);
    if (asset.rimMaskTex) gl.deleteTexture(asset.rimMaskTex);
    if (asset.mesh) {
      if (asset.mesh.vbo) gl.deleteBuffer(asset.mesh.vbo);
      if (asset.mesh.ibo) gl.deleteBuffer(asset.mesh.ibo);
      if (asset.mesh.vao) gl.deleteVertexArray(asset.mesh.vao);
    }
  }

  _isExternalCacheKey(key) {
    return (
      key.includes("::/api/skins/") ||
      key.includes("::http://") ||
      key.includes("::https://") ||
      key.includes("::skin://") ||
      key.includes("::data:") ||
      key.includes("::blob:")
    );
  }

  setExternalVariants(externalList = []) {
    const next = {};
    for (const skin of externalList) {
      if (!skin || !skin.id || (!skin.layers && !skin.internalLayers)) continue;
      next[skin.id] = {
        label: skin.label || skin.id,
        layers: skin.layers || {},
        internalLayers: skin.internalLayers || {},
        external: true,
      };
    }
    // Evict stale external assets & free WebGL resources for any asset not currently bound
    const activeTextures = new Set();
    for (const l of this.layers) {
      if (l.texture) activeTextures.add(l.texture);
      if (l.basePoseAsset?.texture) activeTextures.add(l.basePoseAsset.texture);
    }
    for (const [key, asset] of [...this._layerAssetCache.entries()]) {
      if (this._isExternalCacheKey(key)) {
        this._layerAssetCache.delete(key);
        if (!activeTextures.has(asset.texture)) {
          this._disposeAsset(asset);
        }
      }
    }
    this._externalVariants = next;
  }

  getVariant() {
    return this.currentVariant;
  }

  /**
   * Hot-swap character variant layer textures (and re-baked soft-muscle weights + hit sampleMaps)
   * with zero flicker. Falls back cleanly if a variant asset file is not yet available.
   */
  async setVariant(variantId, opts = {}) {
    const reqId = ++this._variantReqId;
    const variants = this.getVariants();
    const spec = variants[variantId];
    if (!spec) return { ok: false, variant: this.currentVariant, reason: "unknown_variant" };

    const forceReload = !!opts.forceReload;
    const overrides = spec.layers || {};
    const jobs = [];
    for (const layer of this.layers) {
      const targetFile = overrides[layer.id] || layer.def.file;
      if (forceReload || layer.activeFile !== targetFile) {
        jobs.push({ layer, targetFile });
      }
    }

    if (jobs.length === 0) {
      this.currentVariant = variantId;
      this._cachedFootSoles = null;
      if (this.destruction?.enabled) {
        await this.ensureInternalTexturesLoaded(forceReload);
      }
      return { ok: true, variant: variantId };
    }

    const newlyLoaded = [];
    try {
      const assets = [];
      for (const { layer, targetFile } of jobs) {
        const cacheKey = `${layer.id}::${targetFile}`;
        const prevInCache = this._layerAssetCache.get(cacheKey);
        const asset = await this._loadLayerAsset(layer.def, targetFile, forceReload);
        if (asset !== prevInCache) {
          newlyLoaded.push({ cacheKey, asset });
        }
        if (reqId !== this._variantReqId) {
          // Superseded by a newer variant/character switch: dispose staged GPU assets cleanly
          const boundTextures = new Set(this.layers.map((l) => l.texture));
          for (const entry of newlyLoaded) {
            if (this._layerAssetCache.get(entry.cacheKey) === entry.asset) {
              this._layerAssetCache.delete(entry.cacheKey);
            }
            if (!boundTextures.has(entry.asset.texture)) {
              this._disposeAsset(entry.asset);
            }
          }
          this._releaseScratchCanvas();
          return { ok: false, variant: this.currentVariant, reason: "superseded" };
        }
        assets.push(asset);
      }
      this._releaseScratchCanvas();
      jobs.forEach(({ layer }, idx) => {
        const prevBase = layer.basePoseAsset || layer;
        const prevTex = prevBase.texture;
        const prevRimMask = prevBase.rimMaskTex;
        const prevMesh = prevBase.mesh;
        const prevKey = `${layer.id}::${layer.activeFile}`;
        const asset = assets[idx];
        layer.activeFile = asset.file;
        layer.basePoseAsset = {
          file: asset.file,
          texture: asset.texture,
          rimMaskTex: asset.rimMaskTex || null,
          hasMipmap: Boolean(asset.hasMipmap),
          texRect: asset.texRect,
          mesh: asset.mesh,
          sampleMap: asset.sampleMap,
          bbox: layer.def.bbox,
        };
        if (layer.activePose === "normal") {
          layer.texture = asset.texture;
          layer.rimMaskTex = asset.rimMaskTex || null;
          layer.hasMipmap = Boolean(asset.hasMipmap);
          layer.texRect = asset.texRect;
          layer.invTexW = 1.0 / (asset.texRect ? asset.texRect[2] : this.canvasWidth);
          layer.invTexH = 1.0 / (asset.texRect ? asset.texRect[3] : this.canvasHeight);
          layer.sampleMap = asset.sampleMap;
          layer.mesh = asset.mesh;
        }
        const cachedPrev = this._layerAssetCache.get(prevKey);
        if (prevTex !== asset.texture && cachedPrev?.texture !== prevTex) {
          this._disposeAsset({ texture: prevTex, rimMaskTex: prevRimMask, mesh: prevMesh });
        }
        if (layer.isTorso && prevTex !== asset.texture) {
          this._disposeBakedTorso();
        }
      });
      // Evict inactive cached layer assets (both external skins and overridden base layers) so swapping skins never accumulates VRAM
      const activeTextures = new Set();
      for (const l of this.layers) {
        if (l.texture) activeTextures.add(l.texture);
        if (l.basePoseAsset?.texture) activeTextures.add(l.basePoseAsset.texture);
      }
      for (const [key, asset] of [...this._layerAssetCache.entries()]) {
        if (!activeTextures.has(asset.texture)) {
          this._layerAssetCache.delete(key);
          this._disposeAsset(asset);
        }
      }
      this.currentVariant = variantId;
      this._cachedFootSoles = null;
      if (this.destruction?.enabled) {
        await this.ensureInternalTexturesLoaded(forceReload);
      }
      return { ok: true, variant: variantId };
    } catch (err) {
      const boundTextures = new Set(this.layers.map((l) => l.texture));
      for (const entry of newlyLoaded) {
        if (this._layerAssetCache.get(entry.cacheKey) === entry.asset) {
          this._layerAssetCache.delete(entry.cacheKey);
        }
        if (!boundTextures.has(entry.asset.texture)) {
          this._disposeAsset(entry.asset);
        }
      }
      this._releaseScratchCanvas();
      console.warn("[Engine] Variant '%s' asset unavailable:", variantId, err);
      return { ok: false, variant: this.currentVariant, reason: "asset_missing", error: err.message };
    }
  }

  _buildEvalOrder() {
    const visited = new Set();
    const order = [];
    const visit = (layer) => {
      if (visited.has(layer.id)) return;
      if (layer.parentId && this.layerMap.has(layer.parentId)) {
        visit(this.layerMap.get(layer.parentId));
      }
      visited.add(layer.id);
      order.push(layer);
    };
    for (const l of this.layers) visit(l);
    return order;
  }

  setCustomImageLoader(fn) {
    this.customImageLoader = typeof fn === "function" ? fn : null;
  }

  async _decodeBitmapWithCrop(blob, desiredRect, allowScaledCrop = false) {
    const opts = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
    const fullBmp = await createImageBitmap(blob, opts);
    if (!Array.isArray(desiredRect) || desiredRect.length < 4) {
      return { source: fullBmp, texRect: [0, 0, fullBmp.width, fullBmp.height], close: () => fullBmp.close() };
    }
    const [rx0, ry0, rw, rh] = desiredRect;
    if (fullBmp.width === rw && fullBmp.height === rh) {
      return { source: fullBmp, texRect: desiredRect, close: () => fullBmp.close() };
    }
    if (fullBmp.width === this.canvasWidth && fullBmp.height === this.canvasHeight) {
      try {
        const cropped = await createImageBitmap(fullBmp, rx0, ry0, rw, rh, opts);
        fullBmp.close();
        return { source: cropped, texRect: desiredRect, close: () => cropped.close() };
      } catch (_) {
        // Fallback if sub-rect createImageBitmap is unsupported
        return {
          source: fullBmp,
          texRect: [0, 0, this.canvasWidth, this.canvasHeight],
          close: () => fullBmp.close(),
        };
      }
    }
    if (allowScaledCrop) {
      return { source: fullBmp, texRect: desiredRect, close: () => fullBmp.close() };
    }
    return {
      source: fullBmp,
      texRect: [0, 0, fullBmp.width, fullBmp.height],
      close: () => fullBmp.close(),
    };
  }

  async _loadImageSource(url, desiredRect, prefetchedBlobPromise = null, allowScaledCrop = false) {
    const hasRect = Array.isArray(desiredRect) && desiredRect.length >= 4;
    if ((url.startsWith("skin://") || url.startsWith("embedded://")) && this.customImageLoader) {
      allowScaledCrop = true;
      const res = await this.customImageLoader(url);
      if (res instanceof Blob && typeof createImageBitmap === "function") {
        try {
          return await this._decodeBitmapWithCrop(res, desiredRect, allowScaledCrop);
        } catch (_) {
          // Fall back cleanly to HTMLImageElement below (without CSP-blocked fetch(blob:))
        }
      }
      const ownsUrl = res instanceof Blob;
      const blobUrl = ownsUrl ? URL.createObjectURL(res) : res;
      try {
        const img = await this._loadImageElement(blobUrl, false);
        const isFullCanvas = img.naturalWidth === this.canvasWidth && img.naturalHeight === this.canvasHeight;
        const isPreCropped =
          hasRect &&
          ((img.naturalWidth === desiredRect[2] && img.naturalHeight === desiredRect[3]) ||
            (allowScaledCrop && !isFullCanvas));
        return {
          source: img,
          texRect: isPreCropped ? desiredRect : [0, 0, img.naturalWidth || this.canvasWidth, img.naturalHeight || this.canvasHeight],
          close: ownsUrl ? () => URL.revokeObjectURL(blobUrl) : null,
        };
      } catch (err) {
        if (ownsUrl) URL.revokeObjectURL(blobUrl);
        throw err;
      }
    }

    if (typeof createImageBitmap === "function" && typeof fetch === "function") {
      try {
        let blob = prefetchedBlobPromise ? await prefetchedBlobPromise : null;
        if (!blob) {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          blob = await resp.blob();
        }
        return await this._decodeBitmapWithCrop(blob, desiredRect, allowScaledCrop);
      } catch (_) {
        // Fall back to HTMLImageElement below
      }
    }

    const img = await this._loadImageElement(url, true);
    const isFullCanvas = img.naturalWidth === this.canvasWidth && img.naturalHeight === this.canvasHeight;
    const isPreCropped =
      hasRect &&
      ((img.naturalWidth === desiredRect[2] && img.naturalHeight === desiredRect[3]) ||
        (allowScaledCrop && !isFullCanvas));
    return {
      source: img,
      texRect: isPreCropped ? desiredRect : [0, 0, img.naturalWidth || this.canvasWidth, img.naturalHeight || this.canvasHeight],
      close: null,
    };
  }

  _loadImageElement(url, useCors = true) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      if (useCors) img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Failed to load texture: ${url}`));
      img.src = url;
    });
  }

  _createTexture(source, needMipmap = true, allowLazyMipmap = false) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    const sw = source.width || source.naturalWidth || 0;
    const sh = source.height || source.naturalHeight || 0;
    if (!allowLazyMipmap && typeof gl.texStorage2D === "function" && sw > 0 && sh > 0) {
      const levels = needMipmap ? Math.floor(Math.log2(Math.max(sw, sh))) + 1 : 1;
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, sw, sh);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    }
    if (needMipmap) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  /**
   * Build a 1/4-resolution bbox-cropped sample map once at load time for:
   *  1) Baking per-vertex synthetic black-musculature softness weights (`aSoftWeight`)
   *  2) Pixel-accurate pointer hit-testing & armor-vs-muscle material detection
   * Stores 2-byte `[alpha, precomputedSoftness]` for `softMuscle` layers and 1-byte Alpha-only
   * for all other layers (~0.6 MB total).
   */
  _buildLayerSampleMap(source, texRect, needSoft = false) {
    const scale = 4;
    const [rx0, ry0, rw, rh] = texRect;
    const sw = Math.max(1, Math.round(rw / scale));
    const sh = Math.max(1, Math.round(rh / scale));
    if (!this._scratchCanvas) {
      this._scratchCanvas = document.createElement("canvas");
      this._scratchCtx = this._scratchCanvas.getContext("2d", { willReadFrequently: true });
    }
    const c = this._scratchCanvas;
    const ctx = this._scratchCtx;
    c.width = sw;
    c.height = sh;
    ctx.clearRect(0, 0, sw, sh);
    ctx.drawImage(source, 0, 0, sw, sh);
    const rgba = ctx.getImageData(0, 0, sw, sh).data;
    const smCfg = this.manifest?.rigConfig?.softMuscle || {};
    const uniformMode = smCfg.mode === "uniform";
    if (needSoft && !uniformMode) {
      const [lumLo, lumHi] = smCfg.lumRange || [78, 108];
      const [steelLo, steelHi] = smCfg.coolSteelRange || [8, 14];
      const [inkLo, inkHi] = smCfg.pureInkRange || [14, 26];
      const pxCount = sw * sh;
      const packed = new Uint8Array(pxCount * 2);
      for (let i = 0, j = 0, k = 0; i < pxCount; i++, j += 4, k += 2) {
        const a = rgba[j + 3];
        packed[k] = a;
        if (a < 36) {
          packed[k + 1] = 0;
          continue;
        }
        const r = rgba[j];
        const g = rgba[j + 1];
        const b = rgba[j + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const coolSteel = b - r;
        const darkScore = 1.0 - smoothstepJS(lumLo, lumHi, lum);
        const notSteelTint = 1.0 - smoothstepJS(steelLo, steelHi, coolSteel);
        const notPureInk = smoothstepJS(inkLo, inkHi, lum);
        const soft = darkScore * notSteelTint * (0.20 + 0.80 * notPureInk);
        packed[k + 1] = Math.round(soft * 255);
      }
      return {
        offsetX: rx0,
        offsetY: ry0,
        width: sw,
        height: sh,
        scale,
        channels: 2,
        uniformSoft: false,
        data: packed,
      };
    }
    const alpha = new Uint8Array(sw * sh);
    for (let i = 0, j = 3; i < alpha.length; i++, j += 4) {
      alpha[i] = rgba[j];
    }
    return {
      offsetX: rx0,
      offsetY: ry0,
      width: sw,
      height: sh,
      scale,
      channels: 1,
      uniformSoft: Boolean(needSoft && uniformMode),
      data: alpha,
    };
  }

  _computeLayerPatternBounds(def) {
    const bb = def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
    let minX = bb[0];
    let minY = bb[1];
    let maxX = bb[2];
    let maxY = bb[3];
    const bounds = this.manifest?.rigConfig?.softMuscle?.bounds?.[def.id];
    if (bounds) {
      if (typeof bounds.minNormX === "number") minX = Math.max(minX, bounds.minNormX * this.canvasWidth);
      if (typeof bounds.maxNormX === "number") maxX = Math.min(maxX, bounds.maxNormX * this.canvasWidth);
      if (typeof bounds.minNormY === "number") minY = Math.max(minY, bounds.minNormY * this.canvasHeight);
      if (typeof bounds.maxNormY === "number") maxY = Math.min(maxY, bounds.maxNormY * this.canvasHeight);
      if (typeof bounds.minPxX === "number") minX = Math.max(minX, bounds.minPxX);
      if (typeof bounds.maxPxX === "number") maxX = Math.min(maxX, bounds.maxPxX);
    }
    if (def.id === "torso_base") {
      minX = Math.max(minX, 420);
      minY = Math.max(minY, 488);
      maxX = Math.min(maxX, 1332);
      maxY = Math.min(maxY, 1560);
    }
    return [minX, minY, maxX, maxY];
  }

  /**
   * Sample average synthetic-muscle softness (0 = metallic grey armor, 1 = dark charcoal muscle)
   * over a smooth neighborhood around master canvas pixel (px, py).
   * Uses both luminance and cool-steel blue excess (b - r) plus hard anatomical bounds
   * so metallic pauldrons, gauntlets, hands, knees, shins, and feet are always strictly 0.
   */
  _sampleMuscleSoftness(sampleMap, px, py, layerId = null) {
    if (!sampleMap) return 0.0;
    const smCfg = this.manifest?.rigConfig?.softMuscle || {};
    const bounds = smCfg.bounds?.[layerId];
    const nx = px / this.canvasWidth;
    const ny = py / this.canvasHeight;
    if (bounds) {
      if (typeof bounds.minNormY === "number" && ny <= bounds.minNormY) return 0.0;
      if (typeof bounds.maxNormY === "number" && ny >= bounds.maxNormY) return 0.0;
      if (typeof bounds.minNormX === "number" && nx < bounds.minNormX) return 0.0;
      if (typeof bounds.maxNormX === "number" && nx > bounds.maxNormX) return 0.0;
      if (typeof bounds.minPxX === "number" && px < bounds.minPxX) return 0.0;
      if (typeof bounds.maxPxX === "number" && px > bounds.maxPxX) return 0.0;
    } else {
      if ((layerId === "legs_base" || layerId === "pelvis_base" || layerId === "leg_left" || layerId === "leg_right") && ny >= 0.765) return 0.0;
      if ((layerId === "arm_left" || layerId === "arm_right") && (ny <= 0.285 || ny >= 0.475)) return 0.0;
      if (layerId === "neck_collar" && (px < 730 || px > 1022)) return 0.0;
    }

    const { offsetX = 0, offsetY = 0, width, height, scale, data } = sampleMap;
    const cx = Math.round((px - offsetX) / scale);
    const cy = Math.round((py - offsetY) / scale);
    const radius = 4; // ~16px in master canvas space for smooth transitions

    if (sampleMap.uniformSoft) {
      for (let dy = -radius; dy <= radius; dy++) {
        const sy = cy + dy;
        if (sy < 0 || sy >= height) continue;
        const rowBase = sy * width;
        for (let dx = -radius; dx <= radius; dx++) {
          const sx = cx + dx;
          if (sx < 0 || sx >= width) continue;
          if (data[rowBase + sx] >= 36) return 1.0;
        }
      }
      return 0.0;
    }

    if (sampleMap.channels !== 2) return 0.0;
    let sumW = 0;
    let sumSoft = 0;

    for (let dy = -radius; dy <= radius; dy++) {
      const sy = cy + dy;
      if (sy < 0 || sy >= height) continue;
      const rowBase = sy * width;
      for (let dx = -radius; dx <= radius; dx++) {
        const sx = cx + dx;
        if (sx < 0 || sx >= width) continue;
        const idx = (rowBase + sx) * 2;
        const a = data[idx];
        if (a < 36) continue;
        const w = a / 255.0;
        sumSoft += (data[idx + 1] / 255.0) * w;
        sumW += w;
      }
    }
    return sumW > 0.001 ? sumSoft / sumW : 0.0;
  }

  _createGridMesh(bbox, cols, rows, softSampleMap = null, layerId = null, texRect = null) {
    const gl = this.gl;
    const pad = 16;
    const x0 = Math.max(0, (bbox ? bbox[0] : 0) - pad);
    const y0 = Math.max(0, (bbox ? bbox[1] : 0) - pad);
    const x1 = Math.min(this.canvasWidth, (bbox ? bbox[2] : this.canvasWidth) + pad);
    const y1 = Math.min(this.canvasHeight, (bbox ? bbox[3] : this.canvasHeight) + pad);
    const rx0 = texRect ? texRect[0] : 0;
    const ry0 = texRect ? texRect[1] : 0;
    const rw = texRect ? Math.max(1, texRect[2]) : this.canvasWidth;
    const rh = texRect ? Math.max(1, texRect[3]) : this.canvasHeight;

    const verts = [];
    for (let r = 0; r <= rows; r++) {
      const fy = r / rows;
      const py = y0 + (y1 - y0) * fy;
      const v = (py - ry0) / rh;
      for (let c = 0; c <= cols; c++) {
        const fx = c / cols;
        const px = x0 + (x1 - x0) * fx;
        const u = (px - rx0) / rw;
        const sw = softSampleMap ? this._sampleMuscleSoftness(softSampleMap, px, py, layerId) : 0.0;
        verts.push(px, py, u, v, fx, fy, sw);
      }
    }

    const indices = [];
    const stride = cols + 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i0 = r * stride + c;
        const i1 = i0 + 1;
        const i2 = i0 + stride;
        const i3 = i2 + 1;
        indices.push(i0, i1, i2, i1, i3, i2);
      }
    }

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);

    const floatStride = 7 * 4;
    gl.enableVertexAttribArray(this.attribs.localPos);
    gl.vertexAttribPointer(this.attribs.localPos, 2, gl.FLOAT, false, floatStride, 0);

    gl.enableVertexAttribArray(this.attribs.texCoord);
    gl.vertexAttribPointer(this.attribs.texCoord, 2, gl.FLOAT, false, floatStride, 2 * 4);

    gl.enableVertexAttribArray(this.attribs.bboxFrac);
    gl.vertexAttribPointer(this.attribs.bboxFrac, 2, gl.FLOAT, false, floatStride, 4 * 4);

    if (this.attribs.softWeight >= 0) {
      gl.enableVertexAttribArray(this.attribs.softWeight);
      gl.vertexAttribPointer(this.attribs.softWeight, 1, gl.FLOAT, false, floatStride, 6 * 4);
    }

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return { vao, vbo, ibo, count: indices.length };
  }

  _getCanvasRect() {
    if (!this._canvasRect || this._canvasRect.width <= 0 || this._canvasRect.height <= 0) {
      this._canvasRect = this.canvas.getBoundingClientRect();
    }
    return this._canvasRect;
  }

  updateCanvasRect() {
    this._canvasRect = this.canvas.getBoundingClientRect();
    this._needsResize = true;
    return this._canvasRect;
  }

  /**
   * Convert viewport client coordinates (clientX, clientY) to master canvas pixel space (0..W, 0..H).
   */
  screenToCanvas(clientX, clientY) {
    const rect = this._getCanvasRect();
    const ndcX = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2;
    const invVP = this._lastInvViewProj;
    const px = invVP[0] * ndcX + invVP[3] * ndcY + invVP[6];
    const py = invVP[1] * ndcX + invVP[4] * ndcY + invVP[7];
    return {
      x: px,
      y: py,
      normX: px / this.canvasWidth,
      normY: py / this.canvasHeight,
    };
  }

  /**
   * Convert master canvas pixel coordinates (px, py) into stage-local CSS pixels (for ?debugSeams=1 overlay).
   */
  canvasToStage(px, py) {
    const rect = this._getCanvasRect();
    const vp = this._lastViewProj;
    const ndcX = vp[0] * px + vp[3] * py + vp[6];
    const ndcY = vp[1] * px + vp[4] * py + vp[7];
    return {
      x: ((ndcX + 1) * 0.5) * rect.width,
      y: ((1 - ndcY) * 0.5) * rect.height,
    };
  }

  /**
   * Return live intact-leg status for Mecha-Shark Destruction Mode (`count`: 0, 1, or 2).
   * Always reports both legs intact when Destruction Mode is OFF or on non-split characters.
   */
  _getIntactLegStatus() {
    const dmg = this.destruction;
    const active = Boolean(dmg && dmg.enabled);
    const legL = this.layerMap.get("leg_left");
    const legR = this.layerMap.get("leg_right");
    const leftIntact =
      !(active && (dmg.faults?.legLSevered || dmg.faults?.severedParts?.leg_left)) &&
      (!legL || (legL.pose?.opacity ?? 1) > 0.01);
    const rightIntact =
      !(active && (dmg.faults?.legRSevered || dmg.faults?.severedParts?.leg_right)) &&
      (!legR || (legR.pose?.opacity ?? 1) > 0.01);
    return {
      leftIntact,
      rightIntact,
      count: (leftIntact ? 1 : 0) + (rightIntact ? 1 : 0),
    };
  }

  /**
   * Scan the bottom ~48px of opaque pixels in leg `sampleMap`(s) once per character/skin load
   * (< 0.1ms one-shot, 0ms per frame) to locate each boot's exact sole center `(x, y)` in canonical space.
   */
  _computeFootSoles() {
    if (this._cachedFootSoles) return this._cachedFootSoles;

    const scanSoleRange = (sm, xMinLimit, xMaxLimit) => {
      if (!sm || !sm.data || sm.width <= 0 || sm.height <= 0) return null;
      const ch = sm.channels || 1;
      const ox = sm.offsetX || 0;
      const oy = sm.offsetY || 0;
      const sc = sm.scale || 4;
      const w = sm.width;
      const h = sm.height;
      const minSx = Math.max(0, Math.floor((xMinLimit - ox) / sc));
      const maxSx = Math.min(w - 1, Math.ceil((xMaxLimit - ox) / sc));
      if (maxSx < minSx) return null;

      let bottomRow = -1;
      for (let sy = h - 1; sy >= 0; sy--) {
        const rowOff = sy * w;
        for (let sx = minSx; sx <= maxSx; sx++) {
          const a = ch === 1 ? sm.data[rowOff + sx] : sm.data[(rowOff + sx) * 2];
          if (a >= 96) {
            bottomRow = sy;
            break;
          }
        }
        if (bottomRow >= 0) break;
      }
      if (bottomRow < 0) return null;

      const topRow = Math.max(0, bottomRow - Math.max(4, Math.round(48 / sc)));
      let minX = w;
      let maxX = -1;
      for (let sy = topRow; sy <= bottomRow; sy++) {
        const rowOff = sy * w;
        for (let sx = minSx; sx <= maxSx; sx++) {
          const a = ch === 1 ? sm.data[rowOff + sx] : sm.data[(rowOff + sx) * 2];
          if (a >= 96) {
            if (sx < minX) minX = sx;
            if (sx > maxX) maxX = sx;
          }
        }
      }
      if (maxX < minX) return null;
      return {
        x: ox + ((minX + maxX + 1) * 0.5) * sc,
        y: oy + (bottomRow + 1) * sc,
      };
    };

    const legL = this.layerMap.get("leg_left");
    const legR = this.layerMap.get("leg_right");
    const legs = this.layerMap.get("legs_base");

    let leftX = this.canvasWidth * 0.72;
    let leftY = this.canvasHeight - 24;
    let rightX = this.canvasWidth * 0.28;
    let rightY = this.canvasHeight - 24;

    if (legL && legR) {
      const sL = scanSoleRange(legL.sampleMap, 0, this.canvasWidth);
      const sR = scanSoleRange(legR.sampleMap, 0, this.canvasWidth);
      if (sL) {
        leftX = sL.x;
        leftY = sL.y;
      } else if (legL.def?.bbox) {
        const bbL = legL.def.bbox;
        leftX = bbL[0] + (bbL[2] - bbL[0]) * 0.74;
        leftY = bbL[3];
      }
      if (sR) {
        rightX = sR.x;
        rightY = sR.y;
      } else if (legR.def?.bbox) {
        const bbR = legR.def.bbox;
        rightX = bbR[0] + (bbR[2] - bbR[0]) * 0.26;
        rightY = bbR[3];
      }
    } else if (legs) {
      const midX = this.canvasWidth * 0.5;
      const sR = scanSoleRange(legs.sampleMap, 0, midX);
      const sL = scanSoleRange(legs.sampleMap, midX, this.canvasWidth);
      const bb = legs.def?.bbox;
      if (sL) {
        leftX = sL.x;
        leftY = sL.y;
      } else if (bb) {
        leftX = bb[0] + (bb[2] - bb[0]) * 0.86;
        leftY = bb[3];
      }
      if (sR) {
        rightX = sR.x;
        rightY = sR.y;
      } else if (bb) {
        rightX = bb[0] + (bb[2] - bb[0]) * 0.14;
        rightY = bb[3];
      }
    }

    const res = { leftX, leftY, rightX, rightY };
    if (legL?.sampleMap || legR?.sampleMap || legs?.sampleMap) {
      this._cachedFootSoles = res;
    }
    return res;
  }

  /**
   * Return exact canonical foot contact coordinates `{ y, leftX, leftY, rightX, rightY, leftIntact, rightIntact, legCount }`
   * for intact feet when visible inside the viewport (e.g. Full Body view), or `null` when both legs
   * are severed or feet are cropped off-screen (Upper Body / Face Focus) so dust never floats mid-air.
   */
  getLandingFootContact() {
    const legStatus = this._getIntactLegStatus();
    if (legStatus.count <= 0) return null;

    const soles = this._computeFootSoles();
    const extY = this.legExtendPx || 0;
    const legL = this.layerMap.get("leg_left");
    const legR = this.layerMap.get("leg_right");
    const legs = this.layerMap.get("legs_base");

    const xformPt = (layer, lx, ly) => {
      const wm = layer?.worldMat;
      if (!wm) return [lx, ly];
      return [wm[0] * lx + wm[3] * ly + wm[6], wm[1] * lx + wm[4] * ly + wm[7]];
    };

    const [leftX, leftY] = xformPt(legL || legs, soles.leftX, soles.leftY + extY - 4);
    const [rightX, rightY] = xformPt(legR || legs, soles.rightX, soles.rightY + extY - 4);
    const footY =
      legStatus.leftIntact && legStatus.rightIntact
        ? Math.max(leftY, rightY)
        : legStatus.leftIntact
        ? leftY
        : rightY;

    const vp = this._lastViewProj;
    if (vp && Number.isFinite(vp[4])) {
      const ndcY = vp[4] * footY + vp[7];
      // Only spawn ground dust when feet are genuinely inside (or within 4% of) the visible bottom edge
      if (ndcY < -1.04 || ndcY > 0.95) return null;
    }
    return {
      y: footY,
      leftX: legStatus.leftIntact ? leftX : null,
      leftY: legStatus.leftIntact ? leftY : null,
      rightX: legStatus.rightIntact ? rightX : null,
      rightY: legStatus.rightIntact ? rightY : null,
      leftIntact: legStatus.leftIntact,
      rightIntact: legStatus.rightIntact,
      legCount: legStatus.count,
    };
  }

  /**
   * Return the canonical canvas Y coordinate corresponding to the bottom edge of the visible window
   * (used so severed debris lands and rests right on the bottom border of the window).
   */
  getVisibleFloorY() {
    const invVP = this._lastInvViewProj;
    if (invVP && Number.isFinite(invVP[4]) && Math.abs(invVP[4]) > 1e-4) {
      // Bottom of WebGL clip space is ndcY = -1.0 -> py = invVP[4] * (-1) + invVP[7]
      const bottomPy = -invVP[4] + invVP[7];
      if (Number.isFinite(bottomPy) && bottomPy > this.canvasHeight * 0.45 && bottomPy < this.canvasHeight * 1.35) {
        return bottomPy - 14;
      }
    }
    return this.canvasHeight - 24;
  }

  /**
   * Exact CPU mirror of VERT_SRC `tail_bend` (uDeformMode == 2): optional bottom-belly bulge
   * followed by 3-segment spine FK + smooth LBS so hit-testing and VFX match the visually curled tail.
   */
  _evalTailBendLocalInto(layer, lx, ly, out) {
    let py = ly;
    if (this.tailBellyBulge[0] > 0.01) {
      const [bulgePx, cx, rx, sy] = this.tailBellyBulge;
      const bb = layer.def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
      const x0 = Math.max(0, bb[0] - 16);
      const y0 = Math.max(0, bb[1] - 16);
      const x1 = Math.min(this.canvasWidth, bb[2] + 16);
      const y1 = Math.min(this.canvasHeight, bb[3] + 16);
      const fx = Math.max(0, Math.min(1, (lx - x0) / Math.max(1, x1 - x0)));
      const fy = Math.max(0, Math.min(1, (ly - y0) / Math.max(1, y1 - y0)));
      const dxNorm = Math.max(-1, Math.min(1, (fx - cx) / Math.max(0.05, rx)));
      const bx = 0.5 + 0.5 * Math.cos(dxNorm * Math.PI);
      const by = smoothstepJS(sy, 0.98, fy);
      py += bulgePx * bx * by;
    }

    const dp = layer.pose?.deformParams;
    if (!dp || (Math.abs(dp[0]) < 1e-4 && Math.abs(dp[1]) < 1e-4 && Math.abs(dp[2]) < 1e-4)) {
      out[0] = lx;
      out[1] = py;
      return out;
    }

    const aLen = Math.hypot(this.tailAxis[0], this.tailAxis[1]) || 1.0;
    const ax = this.tailAxis[0] / aLen;
    const ay = this.tailAxis[1] / aLen;
    const px = -ay;
    const pyAxis = ax;
    const segL = Math.max(80.0, this.tailSegLen);

    const pivX = layer.pivotPx[0];
    const pivY = layer.pivotPx[1];
    const relX = lx - pivX;
    const relY = py - pivY;
    const along = relX * ax + relY * ay;
    const across = relX * px + relY * pyAxis;

    const th0 = dp[0];
    const th1 = th0 + dp[1];
    const th2 = th1 + dp[2];

    const c0 = Math.cos(th0), s0 = Math.sin(th0);
    const c1 = Math.cos(th1), s1 = Math.sin(th1);
    const c2 = Math.cos(th2), s2 = Math.sin(th2);

    const p1x = c0 * segL, p1y = s0 * segL;
    const p2x = p1x + c1 * segL, p2y = p1y + s1 * segL;

    const qRx = along, qRy = across;
    const q0x = c0 * along - s0 * across;
    const q0y = s0 * along + c0 * across;
    const q1x = p1x + c1 * (along - segL) - s1 * across;
    const q1y = p1y + s1 * (along - segL) + c1 * across;
    const q2x = p2x + c2 * (along - 2.0 * segL) - s2 * across;
    const q2y = p2y + s2 * (along - 2.0 * segL) + c2 * across;

    const u = along / segL;
    const t0 = smoothstepJS(-0.15, 0.55, u);
    const t1 = smoothstepJS(0.55, 1.45, u);
    const t2 = smoothstepJS(1.55, 2.45, u);

    let bx = qRx + (q0x - qRx) * t0;
    let by = qRy + (q0y - qRy) * t0;
    bx = bx + (q1x - bx) * t1;
    by = by + (q1y - by) * t1;
    bx = bx + (q2x - bx) * t2;
    by = by + (q2y - by) * t2;

    out[0] = pivX + ax * bx + px * by;
    out[1] = pivY + ay * bx + pyAxis * by;
    return out;
  }

  _evalTailBendLocal(layer, lx, ly) {
    return this._evalTailBendLocalInto(layer, lx, ly, this._tailF);
  }

  /**
   * Fast 2D Newton-Raphson inverse of `_evalTailBendLocal` (~5 iterations, < 0.05px error)
   * so clicking a strongly curled tail (e.g. legless floor slump) hits the EXACT visual pixel.
   */
  _unwarpTailBendLocal(layer, targetX, targetY) {
    const dp = layer.pose?.deformParams;
    const hasBend = Boolean(dp && (Math.abs(dp[0]) >= 1e-4 || Math.abs(dp[1]) >= 1e-4 || Math.abs(dp[2]) >= 1e-4));
    const out = this._tailUnw;
    if (!hasBend) {
      out[0] = targetX;
      out[1] = this._unwarpLocalY(layer, targetX, targetY);
      return out;
    }

    let x = targetX;
    let y = targetY;
    const eps = 1.0;
    const f = this._tailF;
    const fx = this._tailFx;
    const fy = this._tailFy;
    for (let iter = 0; iter < 6; iter++) {
      this._evalTailBendLocalInto(layer, x, y, f);
      const ex = targetX - f[0];
      const ey = targetY - f[1];
      if (ex * ex + ey * ey < 0.04) break;
      this._evalTailBendLocalInto(layer, x + eps, y, fx);
      this._evalTailBendLocalInto(layer, x, y + eps, fy);
      const j00 = (fx[0] - f[0]) / eps;
      const j10 = (fx[1] - f[1]) / eps;
      const j01 = (fy[0] - f[0]) / eps;
      const j11 = (fy[1] - f[1]) / eps;
      const det = j00 * j11 - j01 * j10;
      if (Math.abs(det) < 1e-4) break;
      const dx = (j11 * ex - j01 * ey) / det;
      const dy = (-j10 * ex + j00 * ey) / det;
      x += Math.max(-240, Math.min(240, dx));
      y += Math.max(-240, Math.min(240, dy));
    }
    out[0] = x;
    out[1] = y;
    return out;
  }

  /**
   * Transform a local pixel point on a layer into world master-canvas coordinates,
   * including live vertex-shader local deformation (`torso_breath`, `tail_bend`, `neck_soft`)
   * so severed-socket dangling cables, breaches, tail hits, and fluid drips stay 100% pixel-welded.
   */
  transformLayerPoint(layerId, lx, ly) {
    const layer = this.layerMap.get(layerId);
    if (!layer) return { x: lx, y: ly };
    let px = lx;
    let py = ly;
    const dMode = layer.deformMode;
    const dp = layer.pose?.deformParams;
    if (dp && dMode === 1) {
      // Exact mirror of VERT_SRC `torso_breath` structural deformation (breath, lean, chestPuff)
      const bb = layer.activeBbox || layer.def?.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
      const y0 = Math.max(0, bb[1] - 16);
      const y1 = Math.min(this.canvasHeight, bb[3] + 16);
      const fy = Math.max(0, Math.min(1, (ly - y0) / Math.max(1, y1 - y0)));
      const breath = dp[0];
      const lean = dp[1];
      const chestPuff = dp[2];
      const upperW = smoothstepJS(0.84, 0.14, fy);
      const midChest = Math.sin(Math.max(0, Math.min(1, (0.84 - fy) / 0.84)) * 3.14159);
      const pivX = layer.pivotPx[0];
      const pivY = layer.pivotPx[1];
      px += (lx - pivX) * ((breath * 0.011 + chestPuff * 0.014) * midChest)
          + Math.sin(lean) * (pivY - ly) * upperW;
      py += -(breath * 9.0 + chestPuff * 10.0) * upperW
          + (1.0 - Math.cos(lean)) * (pivY - ly) * 0.35 * upperW;
    } else if (dMode === 2) {
      // Exact mirror of VERT_SRC `tail_bend` 3-segment spine FK deformation
      const deformed = this._evalTailBendLocal(layer, lx, ly);
      px = deformed[0];
      py = deformed[1];
    } else if (dp && dMode === 6) {
      // Exact mirror of VERT_SRC `neck_soft` upper collar head-bridge deformation
      const bb = layer.activeBbox || layer.def?.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
      const x0 = Math.max(0, bb[0] - 16);
      const y0 = Math.max(0, bb[1] - 16);
      const x1 = Math.min(this.canvasWidth, bb[2] + 16);
      const y1 = Math.min(this.canvasHeight, bb[3] + 16);
      const fx = Math.max(0, Math.min(1, (lx - x0) / Math.max(1, x1 - x0)));
      const fy = Math.max(0, Math.min(1, (ly - y0) / Math.max(1, y1 - y0)));
      const upperFollow =
        smoothstepJS(0.58, 0.10, fy) *
        smoothstepJS(0.18, 0.31, fx) *
        smoothstepJS(0.82, 0.69, fx);
      if (upperFollow > 1e-4) {
        const hx = this.headPivotPx[0];
        const hy = this.headPivotPx[1];
        const rx = lx - hx;
        const ry = ly - hy;
        const a = dp[2] * upperFollow;
        const c = Math.cos(a);
        const s = Math.sin(a);
        px += (hx + (rx * c - ry * s) - lx) + dp[0] * upperFollow;
        py += (hy + (rx * s + ry * c) - ly) + dp[1] * upperFollow;
      }
    }
    const m = layer.worldMat;
    return {
      x: m[0] * px + m[3] * py + m[6],
      y: m[1] * px + m[4] * py + m[7],
    };
  }

  _getInvWorldMat(layer) {
    if (layer._invDirty) {
      mat3InvertInto(layer.worldMat, layer.invWorldMat);
      layer._invDirty = false;
    }
    return layer.invWorldMat;
  }

  _unwarpLocalY(layer, lx, ly) {
    if (layer.id === "legs_base") {
      const ext = this.legExtendPx;
      if (ext <= 0.01) return ly;
      const bb = layer.def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
      const y0 = Math.max(0, bb[1] - 16);
      const y1 = Math.min(this.canvasHeight, bb[3] + 16);
      const span = Math.max(1, y1 - y0);
      if (ly <= y0 + span * 0.32) return ly;
      if (ly >= y1 + ext) return ly - ext;
      let lo = y0;
      let hi = y1;
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) * 0.5;
        const fy = (mid - y0) / span;
        const s1 = smoothstepJS(0.32, 0.60, fy);
        const s2 = smoothstepJS(0.65, 0.86, fy);
        const warped = mid + ext * (0.46 * s1 + 0.54 * s2);
        if (warped < ly) lo = mid;
        else hi = mid;
      }
      return (lo + hi) * 0.5;
    }
    if (layer.id === "tail_back" && this.tailBellyBulge[0] > 0.01) {
      const [bulgePx, cx, rx, sy] = this.tailBellyBulge;
      const bb = layer.def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
      const x0 = Math.max(0, bb[0] - 16);
      const y0 = Math.max(0, bb[1] - 16);
      const x1 = Math.min(this.canvasWidth, bb[2] + 16);
      const y1 = Math.min(this.canvasHeight, bb[3] + 16);
      const spanX = Math.max(1, x1 - x0);
      const spanY = Math.max(1, y1 - y0);
      const fx = (lx - x0) / spanX;
      const dxNorm = Math.max(-1, Math.min(1, (fx - cx) / Math.max(0.05, rx)));
      const bx = 0.5 + 0.5 * Math.cos(dxNorm * Math.PI);
      if (bx <= 1e-4 || ly <= y0 + spanY * sy) return ly;
      const maxBulge = bulgePx * bx;
      if (ly >= y1 + maxBulge) return ly - maxBulge;
      let lo = y0 + spanY * sy;
      let hi = Math.min(y1, ly);
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) * 0.5;
        const fy = (mid - y0) / spanY;
        const warped = mid + maxBulge * smoothstepJS(sy, 0.98, fy);
        if (warped < ly) lo = mid;
        else hi = mid;
      }
      return (lo + hi) * 0.5;
    }
    return ly;
  }

  /**
   * Ultra-fast per-pixel alpha check (zero GPU readPixels stall) for Tauri v2 click-through.
   */
  isOpaqueAt(clientX, clientY, alphaThreshold = 24) {
    if (!this.manifest || this.layers.length === 0) return false;
    const pt = this.screenToCanvas(clientX, clientY);
    if (pt.x < 0 || pt.x > this.canvasWidth || pt.y < 0 || pt.y > this.canvasHeight + this.legExtendPx) {
      return false;
    }
    const hitOrder = this._renderLayers.length === this.layers.length ? this._renderLayers : this.layers;
    for (let i = hitOrder.length - 1; i >= 0; i--) {
      const layer = hitOrder[i];
      if (layer.pose.opacity <= 0.02 || !layer.sampleMap) continue;
      const m = this._getInvWorldMat(layer);
      let lx = m[0] * pt.x + m[3] * pt.y + m[6];
      let ly = m[1] * pt.x + m[4] * pt.y + m[7];
      if (layer.deformMode === 2) {
        const unw = this._unwarpTailBendLocal(layer, lx, ly);
        lx = unw[0];
        ly = unw[1];
      } else {
        ly = this._unwarpLocalY(layer, lx, ly);
      }
      const sm = layer.sampleMap;
      const sx = Math.round((lx - (sm.offsetX || 0)) / sm.scale);
      const sy = Math.round((ly - (sm.offsetY || 0)) / sm.scale);
      if (sx < 0 || sx >= sm.width || sy < 0 || sy >= sm.height) continue;
      const a = sm.channels === 1 ? sm.data[sy * sm.width + sx] : sm.data[(sy * sm.width + sx) * 2];
      if (a >= alphaThreshold) {
        return true;
      }
    }
    return false;
  }

  /**
   * Pixel-accurate hit-test against character layers in canonical canvas pixel space.
   * Used both by pointer clicks (`hitTestPoint`) and 2D ballistic ordnance arrival checks.
   */
  hitTestCanvasPoint(canvasX, canvasY) {
    if (!this.manifest || this.layers.length === 0) return null;
    if (canvasX < 0 || canvasX > this.canvasWidth || canvasY < 0 || canvasY > this.canvasHeight + this.legExtendPx) {
      return null;
    }

    // 1. Find topmost opaque character layer under point (evaluating inverse world matrix + vertex unwarp)
    let hitLayer = null;
    let localX = canvasX;
    let localY = canvasY;

    const hitOrder = this._renderLayers.length === this.layers.length ? this._renderLayers : this.layers;
    for (let i = hitOrder.length - 1; i >= 0; i--) {
      const layer = hitOrder[i];
      if (layer.pose.opacity <= 0.02 || !layer.sampleMap) continue;
      const m = this._getInvWorldMat(layer);
      let lx = m[0] * canvasX + m[3] * canvasY + m[6];
      let ly = m[1] * canvasX + m[4] * canvasY + m[7];
      if (layer.deformMode === 2) {
        const unw = this._unwarpTailBendLocal(layer, lx, ly);
        lx = unw[0];
        ly = unw[1];
      } else {
        ly = this._unwarpLocalY(layer, lx, ly);
      }
      const sm = layer.sampleMap;
      const sx = Math.round((lx - (sm.offsetX || 0)) / sm.scale);
      const sy = Math.round((ly - (sm.offsetY || 0)) / sm.scale);
      if (sx < 0 || sx >= sm.width || sy < 0 || sy >= sm.height) continue;
      const a = sm.channels === 1 ? sm.data[sy * sm.width + sx] : sm.data[(sy * sm.width + sx) * 2];
      if (a >= 36) {
        hitLayer = layer;
        localX = lx;
        localY = ly;
        break;
      }
    }

    if (!hitLayer) return null;

    const normX = localX / this.canvasWidth;
    const normY = localY / this.canvasHeight;

    // 2. Determine touched material using neighborhood softness + anatomical bounds
    const muscleSoft = hitLayer.def.mesh?.softMuscle
      ? this._sampleMuscleSoftness(hitLayer.sampleMap, localX, localY, hitLayer.id)
      : 0.0;

    // 3. Map to semantic body zone (separating metallic extremities from synthetic musculature)
    const splits = this.manifest?.rigConfig?.hitZoneSplits || {};
    const armHandY = splits.armHandNormY ?? 0.475;
    const torsoChestY = splits.torsoChestNormY ?? 0.405;
    const torsoAbsY = splits.torsoAbsNormY ?? 0.56;
    const legsPelvisY = splits.legsPelvisNormY ?? 0.655;
    const legsThighsY = splits.legsThighsNormY ?? 0.765;
    const muscleThreshold = this.manifest?.rigConfig?.softMuscle?.threshold ?? 0.44;

    let zone = "chest";
    if (hitLayer.id === "dorsal_fin") {
      zone = "dorsal_fin";
    } else if (hitLayer.id === "horns") {
      zone = "horns";
    } else if (hitLayer.id === "wing_left") {
      zone = "wing_left";
    } else if (hitLayer.id === "wing_right") {
      zone = "wing_right";
    } else if (
      hitLayer.id === "head_base" ||
      hitLayer.id.startsWith("brow_") ||
      hitLayer.id.startsWith("eye_") ||
      hitLayer.id.startsWith("eyelid_") ||
      hitLayer.id === "jaw_lower" ||
      hitLayer.id === "mouth_inner"
    ) {
      zone = "head";
    } else if (hitLayer.id === "neck_collar") {
      zone = "neck";
    } else if (hitLayer.id === "arm_left") {
      zone = normY >= armHandY ? "hand_left" : "arm_left";
    } else if (hitLayer.id === "arm_right") {
      zone = normY >= armHandY ? "hand_right" : "arm_right";
    } else if (hitLayer.id === "tail_back") {
      zone = "tail";
    } else if (hitLayer.id === "torso_base") {
      zone = normY < torsoChestY ? "chest" : normY < torsoAbsY ? "abs" : "pelvis";
    } else if (hitLayer.id === "pelvis_base") {
      zone = "pelvis";
    } else if (hitLayer.id === "leg_left" || hitLayer.id === "leg_right") {
      zone = normY < legsThighsY ? "thighs" : "feet";
    } else if (hitLayer.id === "legs_base") {
      zone = normY < legsPelvisY ? "pelvis" : normY < legsThighsY ? "thighs" : "feet";
    }

    let material = "armor";
    if (zone === "tail") {
      material = "tail";
    } else if (zone === "wing_left" || zone === "wing_right") {
      material = "wing";
    } else if (
      this.features.softMuscle &&
      zone !== "feet" &&
      zone !== "hand_left" &&
      zone !== "hand_right" &&
      muscleSoft >= muscleThreshold
    ) {
      material = "muscle";
    }

    if (
      material === "muscle" &&
      this.destruction?.enabled &&
      typeof this.destruction._sampleBreachAt === "function"
    ) {
      // Exposed internal machinery (engine, fuel tank, steel endoskeleton) responds as rigid metal, not soft muscle
      const breachAtHit = this.destruction._sampleBreachAt(hitLayer.id, localX, localY);
      if (breachAtHit >= 0.34) {
        material = "armor";
      }
    }

    // Compute normalized bbox fraction for localized elastic poke shader
    const bb = hitLayer.activeBbox || hitLayer.def.bbox || [0, 0, this.canvasWidth, this.canvasHeight];
    const pad = 16;
    const bx0 = Math.max(0, bb[0] - pad);
    const by0 = Math.max(0, bb[1] - pad);
    const bx1 = Math.min(this.canvasWidth, bb[2] + pad);
    const by1 = Math.min(this.canvasHeight, bb[3] + pad);
    const fracX = Math.max(0, Math.min(1, (localX - bx0) / Math.max(1, bx1 - bx0)));
    const fracY = Math.max(0, Math.min(1, (localY - by0) / Math.max(1, by1 - by0)));

    const smCfg = this.manifest?.rigConfig?.softMuscle || {};
    const sfxMaterial = material === "muscle" && smCfg.sfxMaterial ? smCfg.sfxMaterial : material;

    return {
      zone,
      layerId: hitLayer.id,
      material,
      sfxMaterial,
      x: localX,
      y: localY,
      normX,
      normY,
      fracX,
      fracY,
    };
  }

  /**
   * Pixel-accurate hit-test against character layers (front-to-back) & manifest body zones.
   * Returns null if clicking transparent empty space.
   */
  hitTestPoint(clientX, clientY) {
    if (!this.manifest || this.layers.length === 0) return null;
    const pt = this.screenToCanvas(clientX, clientY);
    return this.hitTestCanvasPoint(pt.x, pt.y);
  }

  setCameraPreset(presetName, immediate = false) {
    const p = this.manifest?.cameraPresets?.[presetName];
    if (!p) return;
    this.cameraTarget = { centerX: p.centerX, centerY: p.centerY, zoom: p.zoom };
    if (immediate) {
      this.camera = { ...this.cameraTarget };
    }
  }

  setCameraView(centerX, centerY, zoom, immediate = false) {
    const cx = Math.max(0.04, Math.min(0.96, Number(centerX) || 0.5));
    const cy = Math.max(0.02, Math.min(0.98, Number(centerY) || 0.5));
    const z = Math.max(0.5, Math.min(6.0, Number(zoom) || 1.0));
    this.cameraTarget = { centerX: cx, centerY: cy, zoom: z };
    if (immediate) {
      this.camera = { ...this.cameraTarget };
    }
  }

  getCameraView() {
    return { ...this.cameraTarget };
  }

  panCamera(dxNorm, dyNorm) {
    this.cameraTarget.centerX = Math.max(0.04, Math.min(0.96, this.cameraTarget.centerX - dxNorm / this.cameraTarget.zoom));
    this.cameraTarget.centerY = Math.max(0.02, Math.min(0.98, this.cameraTarget.centerY - dyNorm / this.cameraTarget.zoom));
  }

  zoomCamera(factor) {
    this.cameraTarget.zoom = Math.max(0.5, Math.min(6.0, this.cameraTarget.zoom * factor));
  }

  resize() {
    this._needsResize = false;
    const rect = this.canvas.getBoundingClientRect();
    this._canvasRect = rect;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  setHudBottomInset(ratio = 0.0, immediate = false) {
    const clamped = Math.max(0.0, Math.min(0.55, Number(ratio) || 0.0));
    this.viewBottomInsetTarget = clamped;
    if (immediate) {
      this.viewBottomInset = clamped;
      this.viewBottomInsetVel = 0.0;
    }
  }

  setRetreatPeekAmount(amount = 0.35) {
    const clamped = Math.max(0.15, Math.min(0.65, Number(amount) || 0.35));
    this.retreatPeekAmount = clamped;
    if (this._retreatAnim.mode === "peek" && !this._retreatAnim.active) {
      const [tx, ty, tRot] = this._computeRetreatTargetNdc("peek", this._retreatAnim.edge);
      this.retreatOffsetX = tx;
      this.retreatOffsetY = ty;
      this.retreatRot = tRot;
    }
  }

  _getViewHalfExtents() {
    const vw = Math.max(1, this.canvas.width || 1);
    const vh = Math.max(1, this.canvas.height || 1);
    const viewAspect = vw / vh;
    const charAspect = this.canvasWidth / this.canvasHeight;
    const margin = 1.04;
    let halfH, halfW;
    if (viewAspect >= charAspect) {
      halfH = (this.canvasHeight * margin * 0.5) / this.camera.zoom;
      halfW = halfH * viewAspect;
    } else {
      halfW = (this.canvasWidth * margin * 0.5) / this.camera.zoom;
      halfH = halfW / viewAspect;
    }
    return [halfW, halfH];
  }

  _computeRetreatTargetNdc(mode, edge) {
    if (mode === "visible") return [0.0, 0.0, 0.0];
    const [halfW, halfH] = this._getViewHalfExtents();
    const cx = this.camera.centerX * this.canvasWidth;
    const cy = this.camera.centerY * this.canvasHeight;
    const dir = edge === "left" ? -1 : 1;

    if (mode === "hide") {
      // Slide fully past the chosen screen border with margin so zero armor/wings clip back in
      const farEdgePx = dir > 0 ? -0.08 * this.canvasWidth : 1.08 * this.canvasWidth;
      const baseNdc = (farEdgePx - cx) / Math.max(1.0, halfW);
      return [dir * 1.12 - baseNdc, 0.0, 0.0];
    }

    // mode === "peek": expose user-configured fraction (`retreatPeekAmount`: 0.15..0.65)
    // with a moderate inward lean at lower visibility so shoulders/torso tuck behind the border
    // and minimum 15% shows just one eye and cheek without over-tilting.
    const headDef = this.layerMap.get("head_base")?.def;
    const bb = headDef?.bbox || [this.canvasWidth * 0.34, this.canvasHeight * 0.08, this.canvasWidth * 0.66, this.canvasHeight * 0.28];
    const headCenterX = 0.5 * (bb[0] + bb[2]);
    const headHalfW = Math.max(80, 0.5 * (bb[2] - bb[0]));
    const headCenterY = 0.5 * (bb[1] + bb[3]);

    const amt = Math.max(0.15, Math.min(0.65, Number(this.retreatPeekAmount) || 0.35));
    const normAmt = (amt - 0.15) / 0.50;
    const inward = -dir;
    const legless = this._getIntactLegStatus().count <= 0;

    // At 15%, expose ~0.66 * headHalfW (one eye + cheek); at 35% ~1.20 * headHalfW; at 65% ~2.00 * headHalfW
    const exposePx = headHalfW * (0.26 + 2.68 * amt);
    const peekExposeNdc = Math.max(0.08, Math.min(1.38, exposePx / Math.max(1.0, halfW)));
    const innerHeadPx = dir > 0 ? headCenterX - headHalfW : headCenterX + headHalfW;
    const targetInnerNdc = dir > 0 ? 1.0 - peekExposeNdc : -1.0 + peekExposeNdc;

    // When both legs are severed (slumped on floor), keep peek strictly horizontal with zero tilt/vertical shift
    if (legless) {
      const innerHeadNdc = (innerHeadPx - cx) / Math.max(1.0, halfW);
      return [targetInnerNdc - innerHeadNdc, 0.0, 0.0];
    }

    // Moderate whole-body lean: ~11.5 deg at 15% tapering smoothly to ~4.6 deg at 65%
    const targetRot = inward * (0.20 - 0.12 * normAmt);
    const c = Math.cos(targetRot);
    const s = Math.sin(targetRot);
    const innerHeadRotNdc = (c * (innerHeadPx - cx) - s * (headCenterY - cy)) / Math.max(1.0, halfW);
    const targetX = targetInnerNdc - innerHeadRotNdc;

    // Compensate vertical shift introduced by whole-body peek rotation so the visible
    // peeking head/eye rests at the exact same screen Y height as when visible (0px drift).
    const refX = headCenterX - dir * headHalfW * 0.42;
    const refY = headCenterY;
    const unrotNdcY = -(refY - cy) / Math.max(1.0, halfH);
    const rotNdcY = -(s * (refX - cx) + c * (refY - cy)) / Math.max(1.0, halfH);
    let targetY = unrotNdcY - rotNdcY;
    const finalHeadNdcY = rotNdcY + targetY;
    if (finalHeadNdcY > 0.90) targetY += 0.90 - finalHeadNdcY;
    else if (finalHeadNdcY < -0.90) targetY += -0.90 - finalHeadNdcY;

    return [targetX, targetY, targetRot];
  }

  /**
   * Drive smooth edge-retreat transitions (`"visible"` | `"peek"` | `"hide"`):
   * - `VISIBLE -> HIDE`: snappy ~0.28s low hop-out off the edge (zero anticipation delay).
   * - `PEEK -> HIDE`: crisp ~0.20s horizontal duck back into the edge.
   * - `PEEK`: straight linear-path horizontal glide (no post-slide vertical dip).
   * - `HIDE`/`PEEK -> VISIBLE`: heavy mecha ballistic leap-in with constant-X flight & landing physics.
   */
  setRetreatPose(mode = "visible", edge = "right", opts = {}) {
    const cleanMode = mode === "hide" || mode === "peek" ? mode : "visible";
    const cleanEdge = edge === "left" ? "left" : "right";
    const [toX, toY, toRot] = this._computeRetreatTargetNdc(cleanMode, cleanEdge);
    const anim = this._retreatAnim;
    const prevMode = anim.mode;
    const immediate = Boolean(opts.immediate);
    const wasVisible = prevMode === "visible" && Math.abs(this.retreatOffsetX) <= 0.14;
    const wasRetreated = prevMode !== "visible" || Math.abs(this.retreatOffsetX) > 0.12;
    const hasLegs = this._getIntactLegStatus().count > 0;
    // Keep normal hop/leap motion whenever at least 1 leg remains; when both legs are severed,
    // all hide/peek/restore transitions glide along a straight horizontal path with no hop/landing.
    const isHopOut = !immediate && hasLegs && cleanMode === "visible" && wasRetreated && opts.hop !== false;
    const isHideHop = !immediate && hasLegs && cleanMode === "hide" && wasVisible;

    anim.mode = cleanMode;
    anim.edge = cleanEdge;
    anim.toX = toX;
    anim.toY = toY;
    anim.toRot = toRot;
    anim.landFired = false;
    anim.settleFired = false;

    if (immediate) {
      this.retreatOffsetX = toX;
      this.retreatOffsetY = toY;
      this.retreatRot = toRot;
      this._resetJumpKinematics();
      anim.active = false;
      anim.isHopOut = false;
      anim.isHideHop = false;
      anim.elapsed = anim.duration;
      if (typeof this.onRetreatSettled === "function") {
        this.onRetreatSettled(cleanMode, cleanEdge);
      }
      return;
    }

    anim.fromX = this.retreatOffsetX;
    anim.fromY = this.retreatOffsetY;
    anim.fromRot = this.retreatRot;
    anim.elapsed = 0.0;
    anim.isHopOut = isHopOut;
    anim.isHideHop = isHideHop;
    if (isHopOut) {
      const fromPeek = prevMode === "peek";
      // Clamp apex so head crown never clips past top edge even in upper/face zoom presets
      const [, halfH] = this._getViewHalfExtents();
      const cy = this.camera.centerY * this.canvasHeight;
      const headTopNdc = (cy - this.canvasHeight * 0.055) / Math.max(1.0, halfH);
      const safeCap = Math.max(0.075, Math.min(fromPeek ? 0.135 : 0.175, 0.94 - headTopNdc));
      anim.anticDur = fromPeek ? 0.060 : 0.0;
      anim.flightDur = fromPeek ? 0.30 : 0.36;
      anim.settleDur = 0.24;
      anim.duration = anim.anticDur + anim.flightDur + anim.settleDur;
      anim.hopPeakY = safeCap;
      anim.launchY = anim.fromY + (fromPeek ? -0.020 : 0.012);
      const inwardSign = cleanEdge === "left" ? 1 : -1;
      anim.launchRot = fromPeek ? anim.fromRot : inwardSign * 0.085;
      anim.landY = -0.042;
      anim.skidPeakX = (fromPeek ? 0.028 : 0.040) * inwardSign;
    } else if (isHideHop) {
      // Snappy 0.28s low hop-out off the edge (zero anticipation delay so hiding stays responsive)
      const [, halfH] = this._getViewHalfExtents();
      const cy = this.camera.centerY * this.canvasHeight;
      const headTopNdc = (cy - this.canvasHeight * 0.055) / Math.max(1.0, halfH);
      anim.hopPeakY = Math.max(0.05, Math.min(0.095, 0.94 - headTopNdc));
      anim.duration = 0.28;
    } else if (cleanMode === "hide") {
      this._resetJumpKinematics();
      anim.duration = !hasLegs && wasVisible ? 0.26 : 0.20;
      anim.hopPeakY = 0.0;
    } else if (cleanMode === "visible" && !hasLegs && wasRetreated) {
      this._resetJumpKinematics();
      anim.duration = 0.28;
      anim.hopPeakY = 0.0;
    } else {
      this._resetJumpKinematics();
      anim.duration = 0.24;
      anim.hopPeakY = 0.0;
    }
    anim.active = true;
  }

  _resetJumpKinematics() {
    const jk = this.jumpKinematics;
    jk.active = false;
    jk.phase = "none";
    jk.u = 0.0;
    jk.lean = 0.0;
    jk.airLift = 0.0;
    jk.crouchAmt = 0.0;
    jk.lookAhead = 0.0;
  }

  isRetreatAnimating() {
    return Boolean(this._retreatAnim.active);
  }

  _stepRetreatAnim(safeDt) {
    const anim = this._retreatAnim;
    if (!anim.active) {
      // Keep peek/hide targets aligned if camera zoom or window aspect changes while settled
      if (anim.mode !== "visible") {
        const [tx, ty, tRot] = this._computeRetreatTargetNdc(anim.mode, anim.edge);
        this.retreatOffsetX = tx;
        this.retreatOffsetY = ty;
        this.retreatRot = tRot;
      } else {
        this.retreatRot = 0.0;
      }
      return;
    }

    // Recompute live target in case window resized mid-transition
    const [tx, ty, tRot] = this._computeRetreatTargetNdc(anim.mode, anim.edge);
    anim.toX = tx;
    anim.toY = ty;
    anim.toRot = tRot;
    anim.elapsed += safeDt;

    if (anim.isHopOut) {
      const inward = anim.edge === "left" ? 1 : -1;
      const jk = this.jumpKinematics;
      jk.active = true;
      jk.inward = inward;

      const tAntic = anim.anticDur;
      const tLand = tAntic + anim.flightDur;
      const tEnd = tLand + anim.settleDur;

      if (anim.elapsed < tAntic && tAntic > 0.001) {
        // Phase 1: Brief same-direction push-off coil from PEEK (holds peek lean steady into takeoff
        // so there is zero backward tilt flip or angle snap before ballistic flight)
        const p = Math.min(1.0, anim.elapsed / tAntic);
        const coil = Math.sin(p * Math.PI * 0.5);
        const sm = p * p * (3.0 - 2.0 * p);
        this.retreatOffsetX = anim.fromX - inward * 0.016 * coil;
        this.retreatOffsetY = anim.fromY - 0.020 * coil;
        this.retreatRot = anim.launchRot;
        jk.phase = "antic";
        jk.u = p;
        jk.lean = inward * (0.28 + 0.32 * sm);
        jk.airLift = 0.0;
        jk.crouchAmt = 0.55 * coil;
        jk.lookAhead = inward * (0.55 + 0.45 * sm);
        return;
      }

      if (anim.elapsed < tLand) {
        // Phase 2: True constant-gravity ballistic flight (nearly constant horizontal velocity +
        // asymmetric gravity parabola peaking around ~43-46% and accelerating down into touchdown)
        const u = Math.max(0.0, Math.min(1.0, (anim.elapsed - tAntic) / Math.max(0.05, anim.flightDur)));
        const startX = tAntic > 0.001 ? anim.fromX - inward * 0.016 : anim.fromX;
        const landX = anim.toX - inward * 0.008;
        // Nearly constant ballistic horizontal velocity with subtle ~6% air drag (no mid-air crawl!)
        const xProg = u + 0.06 * u * (1.0 - u);
        this.retreatOffsetX = startX + (landX - startX) * xProg;

        // Exact constant-gravity parabola through y(0)=y0, max=yPeak, y(1)=y1
        const y0 = anim.launchY;
        const y1 = anim.landY;
        const yPeak = Math.max(y0 + 0.04, y1 + 0.06, anim.hopPeakY);
        const h0 = Math.sqrt(Math.max(0.001, yPeak - y0));
        const h1 = Math.sqrt(Math.max(0.001, yPeak - y1));
        const uApex = h0 / (h0 + h1);
        const v0 = (2.0 * (yPeak - y0)) / Math.max(0.05, uApex);
        const g = v0 / Math.max(0.05, uApex);
        this.retreatOffsetY = y0 + v0 * u - 0.5 * g * u * u;

        // Strictly continuous monotonic pitch arc unwinding smoothly from launchRot into touchdown brace (0.052)
        const pitchEase = smoothstepJS(0.0, 1.0, u);
        const endRot = inward * 0.052;
        this.retreatRot = anim.launchRot + (endRot - anim.launchRot) * pitchEase;

        jk.phase = "flight";
        jk.u = u;
        jk.lean = inward * (0.60 - 0.14 * smoothstepJS(0.15, 1.0, u));
        jk.airLift = Math.sin(u * Math.PI);
        jk.crouchAmt =
          (tAntic > 0.001 ? 0.55 * (1.0 - smoothstepJS(0.0, 0.25, u)) : 0.0) +
          smoothstepJS(0.75, 1.0, u) * 0.45;
        jk.lookAhead = inward * (1.0 - 0.65 * u);
        return;
      }

      // Phase 3: Heavy touchdown impact, short grounded braking skid, & knee-crouch recovery
      if (!anim.landFired) {
        anim.landFired = true;
        if (typeof this.onRetreatHopLand === "function") {
          const strength = Math.abs(anim.fromX) > 1.15 ? 1.12 : 0.92;
          this.onRetreatHopLand(anim.edge, strength);
        }
      }

      const w = Math.max(0.0, Math.min(1.0, (anim.elapsed - tLand) / Math.max(0.05, anim.settleDur)));
      const landX = anim.toX - inward * 0.008;
      // Short grounded skid overshooting slightly past target as boots plant and brake cleanly to 0
      const skid = anim.skidPeakX * Math.sin(Math.min(1.0, w * 1.15) * Math.PI) * Math.pow(1.0 - w, 1.35);
      const baseRem = (landX - anim.toX) * Math.pow(1.0 - w, 2.2);
      this.retreatOffsetX = anim.toX + baseRem + skid;

      // Vertical compression dips slightly deeper right after contact (w~0.18) then stands firmly to 0
      const extraDip = -0.016 * Math.sin(Math.min(1.0, w / 0.45) * Math.PI) * (1.0 - w);
      const standUp = anim.landY * Math.pow(1.0 - w, 1.9);
      this.retreatOffsetY = anim.toY + standUp + extraDip;

      // Forward momentum tilt absorbs into boots and smoothly uprights (exact continuity from 0.052)
      this.retreatRot = inward * 0.052 * Math.pow(1.0 - w, 1.75);

      jk.phase = "settle";
      jk.u = w;
      jk.lean = inward * 0.46 * Math.pow(1.0 - w, 1.8);
      jk.airLift = 0.0;
      jk.crouchAmt = Math.pow(1.0 - w, 1.6);
      jk.lookAhead = inward * 0.35 * (1.0 - w);

      if (anim.elapsed >= tEnd) {
        this.retreatOffsetX = anim.toX;
        this.retreatOffsetY = anim.toY;
        this.retreatRot = 0.0;
        this._resetJumpKinematics();
        anim.active = false;
        anim.isHopOut = false;
        if (!anim.settleFired) {
          anim.settleFired = true;
          if (typeof this.onRetreatSettled === "function") {
            this.onRetreatSettled(anim.mode, anim.edge);
          }
        }
      }
      return;
    }

    const t = Math.min(1.0, anim.elapsed / Math.max(0.05, anim.duration));
    if (anim.isHideHop) {
      // Snappy ~0.28s low ballistic hop off the border (forward lean + shallow arc, zero hesitation)
      const outward = anim.edge === "left" ? -1 : 1;
      const jk = this.jumpKinematics;
      const xProg = Math.pow(t, 1.14);
      this.retreatOffsetX = anim.fromX + (anim.toX - anim.fromX) * xProg;

      // Shallow asymmetric low arc peaking near t ~ 0.38 and accelerating out
      const arcU = Math.pow(t, 0.85);
      const lowArc = 4.0 * arcU * (1.0 - arcU) * anim.hopPeakY;
      this.retreatOffsetY = anim.fromY + (anim.toY - anim.fromY) * xProg + lowArc;
      this.retreatRot = outward * 0.068 * Math.sin(t * Math.PI * 0.85);

      jk.active = true;
      jk.phase = "hide_hop";
      jk.u = t;
      jk.inward = outward;
      jk.lean = outward * (0.45 + 0.45 * Math.sin(t * Math.PI * 0.85));
      jk.airLift = Math.sin(t * Math.PI) * 0.65;
      jk.crouchAmt = t < 0.18 ? (1.0 - t / 0.18) * 0.28 : 0.0;
      jk.lookAhead = outward * 0.90;
    } else if (anim.mode === "hide") {
      // Fast crisp straight tuck back into edge from PEEK
      const easeInOut = t < 0.5 ? 2.0 * t * t : 1.0 - Math.pow(-2.0 * t + 2.0, 2) * 0.5;
      this.retreatOffsetX = anim.fromX + (anim.toX - anim.fromX) * easeInOut;
      this.retreatOffsetY = anim.fromY + (anim.toY - anim.fromY) * easeInOut;
      this.retreatRot = anim.fromRot + (anim.toRot - anim.fromRot) * easeInOut;
    } else {
      // Smooth ease-out glide into PEEK (matching lean & exposure simultaneously)
      const s = 1.0 - t;
      const easeOut = 1.0 - s * s * s;
      this.retreatOffsetX = anim.fromX + (anim.toX - anim.fromX) * easeOut;
      this.retreatOffsetY = anim.fromY + (anim.toY - anim.fromY) * easeOut;
      this.retreatRot = anim.fromRot + (anim.toRot - anim.fromRot) * easeOut;
    }

    if (t >= 1.0) {
      this.retreatOffsetX = anim.toX;
      this.retreatOffsetY = anim.toY;
      this.retreatRot = anim.toRot;
      this._resetJumpKinematics();
      anim.active = false;
      anim.isHopOut = false;
      anim.isHideHop = false;
      if (!anim.settleFired) {
        anim.settleFired = true;
        if (typeof this.onRetreatSettled === "function") {
          this.onRetreatSettled(anim.mode, anim.edge);
        }
      }
    }
  }

  _computeViewProj(out) {
    const vw = Math.max(1, this.canvas.width);
    const vh = Math.max(1, this.canvas.height);
    const viewAspect = vw / vh;
    const charAspect = this.canvasWidth / this.canvasHeight;

    // Fit full character height (with 4% breathing margin) at zoom=1.0
    const margin = 1.04;
    let halfH, halfW;
    if (viewAspect >= charAspect) {
      halfH = (this.canvasHeight * margin * 0.5) / this.camera.zoom;
      halfW = halfH * viewAspect;
    } else {
      halfW = (this.canvasWidth * margin * 0.5) / this.camera.zoom;
      halfH = halfW / viewAspect;
    }

    const cx = this.camera.centerX * this.canvasWidth;
    const cy = this.camera.centerY * this.canvasHeight;

    // Pixel space (y down) -> WebGL clip space (x: -1..1, y: +1..-1)
    const sx = 1.0 / halfW;
    const sy = -1.0 / halfH;
    let shiftNdcY = 0.0;
    if (this.viewBottomInset > 0.001) {
      // Gently lift character upper body into the unobstructed top half when a small-window
      // bottom-sheet HUD is open, while keeping the head/crown cleanly inside the top edge.
      const desiredShift = this.viewBottomInset * 0.92;
      const headTopPx = this.canvasHeight * 0.045;
      const headTopNdc = (cy - headTopPx) / Math.max(1.0, halfH);
      const maxSafeShift = Math.max(0.0, 0.96 - headTopNdc);
      shiftNdcY = Math.min(desiredShift, maxSafeShift);
    }
    const tx = -cx * sx + this.retreatOffsetX;
    const ty = -cy * sy + shiftNdcY + this.retreatOffsetY;

    if (Math.abs(this.retreatRot) > 1e-4) {
      // Restrained whole-body ballistic pitch around character center of mass during leap-in
      const c = Math.cos(this.retreatRot);
      const s = Math.sin(this.retreatRot);
      const m00 = c * sx;
      const m01 = s * sy;
      const m10 = -s * sx;
      const m11 = c * sy;
      out[0] = m00; out[1] = m01; out[2] = 0;
      out[3] = m10; out[4] = m11; out[5] = 0;
      out[6] = -(m00 * cx + m10 * cy) + this.retreatOffsetX;
      out[7] = -(m01 * cx + m11 * cy) + shiftNdcY + this.retreatOffsetY;
      out[8] = 1;
      return out;
    }

    out[0] = sx; out[1] = 0;  out[2] = 0;
    out[3] = 0;  out[4] = sy; out[5] = 0;
    out[6] = tx; out[7] = ty; out[8] = 1;
    return out;
  }

  _updateHierarchy() {
    const local = this._tmpLocalMat;
    for (const layer of this.evalOrder) {
      const p = layer.pose;
      const parent = layer.parent;
      if (parent) {
        mat3LocalPivotInto(
          layer.pivotPx[0],
          layer.pivotPx[1],
          p.tx,
          p.ty,
          p.rot,
          p.sx,
          p.sy,
          local
        );
        mat3MultiplyInto(parent.worldMat, local, layer.worldMat);
      } else {
        mat3LocalPivotInto(
          layer.pivotPx[0],
          layer.pivotPx[1],
          p.tx,
          p.ty,
          p.rot,
          p.sx,
          p.sy,
          layer.worldMat
        );
      }
      if (layer.isClipMask) {
        mat3InvertInto(layer.worldMat, layer.invWorldMat);
        layer._invDirty = false;
      } else {
        layer._invDirty = true;
      }
    }
  }

  _drawDanglingRange(danglingList, minZ, maxZ, state) {
    const gl = this.gl;
    const u = this.uniforms;
    const strip = this._danglingStripMesh;
    let drewAny = false;
    for (let i = 0; i < danglingList.length; i++) {
      const c = danglingList[i];
      if (c.z <= minZ || c.z > maxZ) continue;
      const asset = this._danglingAssets.get(c.assetId);
      if (!asset?.texture) continue;

      if (!drewAny) {
        drewAny = true;
        if (state.blendMode !== 0) {
          gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          state.blendMode = 0;
        }
        if (state.lastUseMask !== 0) { gl.uniform1i(u.useMask, 0); state.lastUseMask = 0; }
        if (state.lastIsBloom !== 0) { gl.uniform1i(u.isBloom, 0); state.lastIsBloom = 0; }
        if (state.lastBlush !== 0) { gl.uniform1f(u.blush, 0.0); state.lastBlush = 0; }
        if (state.lastSuitPattern !== 0.0) { gl.uniform1f(u.suitPattern, 0.0); state.lastSuitPattern = 0.0; }
        if (state.lastHipFeather !== 0.0) { gl.uniform1f(u.hipSeamFeather, 0.0); state.lastHipFeather = 0.0; }
        if (state.lastCableFade !== 1.0) { gl.uniform1f(u.cableRootFade, 1.0); state.lastCableFade = 1.0; }
        if (state.lastRimInt !== 0.0) { gl.uniform1f(u.rimIntensity, 0.0); state.lastRimInt = 0.0; }
        if (state.lastUseDamage !== 0) { gl.uniform1i(u.useDamage, 0); state.lastUseDamage = 0; }
        gl.bindVertexArray(strip.vao);
        gl.uniform2f(u.tailAxis, 0.0, 1.0);
        gl.uniform1f(u.tailSegLen, 105.0);
        gl.uniform4f(u.tailBellyBulge, 0.0, 0.5, 0.25, 0.7);
        gl.uniform2f(u.pivotPx, 0.0, 0.0);
        gl.uniform1i(u.deformMode, 2);
        state.lastDeformMode = 2;
        gl.uniform3f(u.tint, 1.0, 1.0, 1.0);
        state.lastTintR = 1.0; state.lastTintG = 1.0; state.lastTintB = 1.0;
        gl.uniform1f(u.intensity, 1.0);
        state.lastIntensity = 1.0;
      }

      const sx = (c.flipX ? -1.0 : 1.0) * (c.width / strip.baseW);
      const sy = c.height / strip.baseH;
      const cMat = mat3LocalPivotInto(0, 0, c.worldX, c.worldY, c.baseRot || 0, sx, sy, this._tmpLocalMat);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, asset.texture);
      gl.uniform2f(u.texelSize, 1.0 / Math.max(1, asset.width), 1.0 / Math.max(1, asset.height));
      gl.uniformMatrix3fv(u.worldMat, false, cMat);
      const cOp = c.opacity ?? 1.0;
      if (cOp !== state.lastOpacity) {
        gl.uniform1f(u.opacity, cOp);
        state.lastOpacity = cOp;
      }
      gl.uniform4f(u.deformParams, c.a0, c.a1, c.a2, 0.0);
      gl.drawElements(gl.TRIANGLES, strip.count, gl.UNSIGNED_SHORT, 0);
    }
    if (drewAny) {
      gl.uniform2f(u.tailAxis, this.tailAxis[0], this.tailAxis[1]);
      gl.uniform1f(u.tailSegLen, this.tailSegLen);
      gl.uniform4f(
        u.tailBellyBulge,
        this.tailBellyBulge[0],
        this.tailBellyBulge[1],
        this.tailBellyBulge[2],
        this.tailBellyBulge[3]
      );
    }
  }

  render(dt) {
    if (this.contextLost) return;
    if (this._needsResize || this.canvas.width <= 0 || this.canvas.height <= 0) {
      this.resize();
    }

    // Smooth camera & ambient rim color interpolation (zero allocations)
    const safeDt = Math.max(0, Math.min(Number(dt) || 0, 0.05));
    const k = 1 - Math.exp(-8.5 * safeDt);
    this.camera.centerX += (this.cameraTarget.centerX - this.camera.centerX) * k;
    this.camera.centerY += (this.cameraTarget.centerY - this.camera.centerY) * k;
    this.camera.zoom += (this.cameraTarget.zoom - this.camera.zoom) * k;

    // Critically damped 2nd-order spring for HUD bottom-sheet lift:
    // starts at zero velocity (no jarring frame-1 snap) and glides gently without overshoot
    const insetDiff = this.viewBottomInset - this.viewBottomInsetTarget;
    if (Math.abs(insetDiff) > 0.0004 || Math.abs(this.viewBottomInsetVel) > 0.0008) {
      const insetDt = Math.min(safeDt, 0.025);
      const insetOmega = 9.5;
      const insetExp = Math.exp(-insetOmega * insetDt);
      const insetTemp = (this.viewBottomInsetVel + insetOmega * insetDiff) * insetDt;
      this.viewBottomInsetVel = (this.viewBottomInsetVel - insetOmega * insetTemp) * insetExp;
      this.viewBottomInset = this.viewBottomInsetTarget + (insetDiff + insetTemp) * insetExp;
    } else {
      this.viewBottomInset = this.viewBottomInsetTarget;
      this.viewBottomInsetVel = 0.0;
    }
    // Advance retreat / peek / hop-out NDC transform before building viewProj
    this._stepRetreatAnim(safeDt);

    const kRim = 1 - Math.exp(-4.5 * safeDt);
    this.rimColor[0] += (this.rimColorTarget[0] - this.rimColor[0]) * kRim;
    this.rimColor[1] += (this.rimColorTarget[1] - this.rimColor[1]) * kRim;
    this.rimColor[2] += (this.rimColorTarget[2] - this.rimColor[2]) * kRim;
    this.rimStrength += (this.rimStrengthTarget - this.rimStrength) * kRim;

    this._updateHierarchy();

    // Pre-bake static `torso_base` 20-tap crevice softening offscreen once (0 blur taps per frame)
    const torsoLayer = this._torsoLayer;
    const bakedTorsoTex = torsoLayer ? this._ensureTorsoSuitBake(torsoLayer) : null;

    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);

    if (this._staticUniformsDirty) {
      this._staticUniformsDirty = false;
      gl.uniform2f(this.uniforms.headPivotPx, this.headPivotPx[0], this.headPivotPx[1]);
      gl.uniform2f(this.uniforms.tailAxis, this.tailAxis[0], this.tailAxis[1]);
      gl.uniform1f(this.uniforms.tailSegLen, this.tailSegLen);
      gl.uniform4f(
        this.uniforms.tailBellyBulge,
        this.tailBellyBulge[0],
        this.tailBellyBulge[1],
        this.tailBellyBulge[2],
        this.tailBellyBulge[3]
      );
      gl.uniform4f(
        this.uniforms.torsoZones,
        this.torsoZones[0],
        this.torsoZones[1],
        this.torsoZones[2],
        this.torsoZones[3]
      );
      gl.uniform2f(this.uniforms.blushCenterR, this.blushCfg.rightCenter[0], this.blushCfg.rightCenter[1]);
      gl.uniform2f(this.uniforms.blushCenterL, this.blushCfg.leftCenter[0], this.blushCfg.leftCenter[1]);
      gl.uniform2f(this.uniforms.blushRadius, this.blushCfg.radius[0], this.blushCfg.radius[1]);
      gl.uniform2f(this.uniforms.blushMouthFadeY, this.blushCfg.mouthFadeY[0], this.blushCfg.mouthFadeY[1]);
      gl.uniform1i(this.uniforms.tex, 0);
      gl.uniform1i(this.uniforms.maskTex, 1);
      gl.uniform1i(this.uniforms.rimMaskTex, 2);
      gl.uniform1i(this.uniforms.damageTex, 3);
      gl.uniform1i(this.uniforms.internalTex, 4);
      gl.uniform1i(this.uniforms.useDamage, 0);
      gl.uniform1i(this.uniforms.hasInternalTex, 0);
      gl.uniform1f(this.uniforms.cableRootFade, 0.0);
      gl.uniformMatrix3fv(this.uniforms.invMaskMat, false, this._identityMat);
      gl.uniform4f(this.uniforms.maskRect, 0, 0, this.canvasWidth, this.canvasHeight);
    }

    const viewProj = this._computeViewProj(this._lastViewProj);
    mat3InvertInto(viewProj, this._lastInvViewProj);
    gl.uniformMatrix3fv(this.uniforms.viewProj, false, viewProj);
    gl.uniform3f(this.uniforms.rimColor, this.rimColor[0], this.rimColor[1], this.rimColor[2]);

    const u = this.uniforms;
    const rimGlobal = this.rimEnabled ? this.rimIntensity * this.rimStrength : 0.0;
    const suitPatternOn = this.suitPattern > 0.001;
    const isVariationVariant = this.currentVariant !== "standard";

    const rState = this._renderState || (this._renderState = {
      blendMode: -1,
      lastUseMask: -1,
      lastMaskLayer: null,
      lastUseRimMask: -1,
      lastUseDamage: -1,
      lastHasInternal: -1,
      lastIsBloom: -1,
      lastBlush: -1,
      lastSuitPattern: -1,
      lastHipFeather: -1,
      lastCableFade: -1,
      lastRimInt: -1,
      lastRimRad: -1,
      lastDeformMode: -1,
      lastTintR: -1,
      lastTintG: -1,
      lastTintB: -1,
      lastIntensity: -1,
      lastOpacity: -1,
    });
    rState.blendMode = -1;
    rState.lastUseMask = -1;
    rState.lastMaskLayer = null;
    rState.lastUseRimMask = -1;
    rState.lastUseDamage = -1;
    rState.lastHasInternal = -1;
    rState.lastIsBloom = -1;
    rState.lastBlush = -1;
    rState.lastSuitPattern = -1;
    rState.lastHipFeather = -1;
    rState.lastCableFade = -1;
    rState.lastRimInt = -1;
    rState.lastRimRad = -1;
    rState.lastDeformMode = -1;
    rState.lastTintR = -1;
    rState.lastTintG = -1;
    rState.lastTintB = -1;
    rState.lastIntensity = -1;
    rState.lastOpacity = -1;
    const destructionOn = Boolean(this.destruction?.enabled);

    const danglingList = this.destruction?.getDanglingCables?.();
    const hasDangling = Boolean(danglingList && danglingList.length > 0 && this._danglingStripMesh);
    // Zero-frame-lag anchor sync: re-evaluate every attached cable root after `_updateHierarchy()` so cables
    // stay 100% pixel-welded to moving torso_base/pelvis_base/neck_collar sockets every frame!
    if (hasDangling) {
      for (let i = 0; i < danglingList.length; i++) {
        const c = danglingList[i];
        if (c.detached) continue;
        const livePt = this.transformLayerPoint(c.parentId, c.lx, c.ly);
        c.worldX = livePt.x;
        c.worldY = livePt.y;
      }
    }

    let prevLayerZ = -9999;
    const drawOrder = this._renderLayers.length === this.layers.length ? this._renderLayers : this.layers;
    const frustumCull = this._retreatAnim.mode === "peek" || Math.abs(this.retreatOffsetX) > 0.05;
    const vp0 = viewProj[0], vp1 = viewProj[1], vp3 = viewProj[3], vp4 = viewProj[4], vp6 = viewProj[6], vp7 = viewProj[7];
    for (const layer of drawOrder) {
      const layerZ = layer.zOverride !== null && layer.zOverride !== undefined ? layer.zOverride : layer.def.z;
      if (hasDangling && layerZ > prevLayerZ) {
        this._drawDanglingRange(danglingList, prevLayerZ, layerZ, rState);
      }
      prevLayerZ = Math.max(prevLayerZ, layerZ);
      const p = layer.pose;
      if (p.opacity <= 0.004) continue;

      // Zero-alloc NDC frustum cull while peeking/retreating: skips off-screen limbs/torso/tail draw calls & fragment fill
      if (frustumCull) {
        const tr = layer.texRect;
        const pad = layer.deformMode === 2 ? 160.0 : 64.0;
        const x0 = (tr ? tr[0] : 0) - pad;
        const y0 = (tr ? tr[1] : 0) - pad;
        const x1 = (tr ? tr[0] + tr[2] : this.canvasWidth) + pad;
        const y1 = (tr ? tr[1] + tr[3] : this.canvasHeight) + pad;
        const wm = layer.worldMat;
        const w0 = wm[0], w1 = wm[1], w3 = wm[3], w4 = wm[4], w6 = wm[6], w7 = wm[7];
        // Compose m = viewProj * worldMat (2D affine)
        const m0 = vp0 * w0 + vp3 * w1;
        const m1 = vp1 * w0 + vp4 * w1;
        const m3 = vp0 * w3 + vp3 * w4;
        const m4 = vp1 * w3 + vp4 * w4;
        const m6 = vp0 * w6 + vp3 * w7 + vp6;
        const m7 = vp1 * w6 + vp4 * w7 + vp7;
        const ax0 = m0 * x0, ax1 = m0 * x1, bx0 = m3 * y0, bx1 = m3 * y1;
        const minX = (ax0 < ax1 ? ax0 : ax1) + (bx0 < bx1 ? bx0 : bx1) + m6;
        const maxX = (ax0 > ax1 ? ax0 : ax1) + (bx0 > bx1 ? bx0 : bx1) + m6;
        if (maxX < -1.03 || minX > 1.03) continue;
        const ay0 = m1 * x0, ay1 = m1 * x1, by0 = m4 * y0, by1 = m4 * y1;
        const minY = (ay0 < ay1 ? ay0 : ay1) + (by0 < by1 ? by0 : by1) + m7;
        const maxY = (ay0 > ay1 ? ay0 : ay1) + (by0 > by1 ? by0 : by1) + m7;
        if (maxY < -1.03 || minY > 1.03) continue;
      }

      const isTorso = layer.isTorso;
      const useBakedTorso = isTorso && bakedTorsoTex !== null;
      const dMode = layer.deformMode;

      gl.bindVertexArray(layer.mesh.vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, useBakedTorso ? bakedTorsoTex : layer.texture);
      gl.uniform2f(u.texelSize, layer.invTexW, layer.invTexH);

      const maskLayer = layer.clipMaskLayer;
      if (maskLayer) {
        if (rState.lastMaskLayer !== maskLayer) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, maskLayer.texture);
          gl.uniformMatrix3fv(u.invMaskMat, false, maskLayer.invWorldMat);
          const mRect = maskLayer.texRect;
          gl.uniform4f(
            u.maskRect,
            mRect ? mRect[0] : 0,
            mRect ? mRect[1] : 0,
            mRect ? mRect[2] : this.canvasWidth,
            mRect ? mRect[3] : this.canvasHeight
          );
          rState.lastMaskLayer = maskLayer;
        }
        if (rState.lastUseMask !== 1) {
          gl.uniform1i(u.useMask, 1);
          rState.lastUseMask = 1;
        }
      } else if (rState.lastUseMask !== 0) {
        gl.uniform1i(u.useMask, 0);
        rState.lastUseMask = 0;
      }

      gl.uniformMatrix3fv(u.worldMat, false, layer.worldMat);
      gl.uniform2f(u.pivotPx, layer.pivotPx[0], layer.pivotPx[1]);
      if (dMode !== rState.lastDeformMode) {
        gl.uniform1i(u.deformMode, dMode);
        rState.lastDeformMode = dMode;
      }

      if (dMode !== 0) {
        gl.uniform4f(u.deformParams, p.deformParams[0], p.deformParams[1], p.deformParams[2], p.deformParams[3]);
        if (dMode === 1 || dMode === 3 || dMode === 4 || dMode === 6) {
          gl.uniform4f(u.softJiggle, p.softJiggle[0], p.softJiggle[1], p.softJiggle[2], p.softJiggle[3]);
          gl.uniform4f(u.softImpulse, p.softImpulse[0], p.softImpulse[1], p.softImpulse[2], p.softImpulse[3]);
          if (dMode === 1 || dMode === 4) {
            gl.uniform4f(u.softJiggleAux, p.softJiggleAux[0], p.softJiggleAux[1], p.softJiggleAux[2], p.softJiggleAux[3]);
          }
          if (dMode === 1) {
            gl.uniform2f(u.pelvisSoft, p.pelvisSoft[0], p.pelvisSoft[1]);
          }
        }
      }

      // Standard alpha blend pass
      if (rState.blendMode !== 0) {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        rState.blendMode = 0;
      }
      const tr = p.tint[0], tg = p.tint[1], tb = p.tint[2];
      if (tr !== rState.lastTintR || tg !== rState.lastTintG || tb !== rState.lastTintB) {
        gl.uniform3f(u.tint, tr, tg, tb);
        rState.lastTintR = tr; rState.lastTintG = tg; rState.lastTintB = tb;
      }
      if (p.intensity !== rState.lastIntensity) {
        gl.uniform1f(u.intensity, p.intensity);
        rState.lastIntensity = p.intensity;
      }
      if (p.opacity !== rState.lastOpacity) {
        gl.uniform1f(u.opacity, p.opacity);
        rState.lastOpacity = p.opacity;
      }
      if (rState.lastIsBloom !== 0) {
        gl.uniform1i(u.isBloom, 0);
        rState.lastIsBloom = 0;
      }
      const blushVal = p.blush || 0;
      if (blushVal !== rState.lastBlush) {
        gl.uniform1f(u.blush, blushVal);
        rState.lastBlush = blushVal;
      }
      const patVal = layer.hasSuitPattern && suitPatternOn ? this.suitPattern : 0.0;
      if (patVal !== rState.lastSuitPattern) {
        gl.uniform1f(u.suitPattern, patVal);
        rState.lastSuitPattern = patVal;
      }
      if (patVal > 0.001 && layer.patternBounds) {
        const bounds = layer.patternBounds;
        gl.uniform4f(u.patternBounds, bounds[0], bounds[1], bounds[2], bounds[3]);
        gl.uniform1f(u.groinPatternScale, isTorso && isVariationVariant ? 0.42 : 1.0);
      }
      const hipVal = this.features.hipSeamFeather && isTorso ? 1.0 : 0.0;
      if (hipVal !== rState.lastHipFeather) {
        gl.uniform1f(u.hipSeamFeather, hipVal);
        rState.lastHipFeather = hipVal;
      }
      if (rState.lastCableFade !== 0.0) {
        gl.uniform1f(u.cableRootFade, 0.0);
        rState.lastCableFade = 0.0;
      }

      const rimIntVal = layer.canHaveRim ? rimGlobal * layer.rimScale : 0.0;
      if (rimIntVal !== rState.lastRimInt) {
        gl.uniform1f(u.rimIntensity, rimIntVal);
        rState.lastRimInt = rimIntVal;
      }
      if (rimIntVal > 0.002) {
        if (layer.rimMaskTex) {
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, layer.rimMaskTex);
          if (rState.lastUseRimMask !== 1) {
            gl.uniform1i(u.useRimMask, 1);
            rState.lastUseRimMask = 1;
          }
        } else {
          if (rState.lastUseRimMask !== 0) {
            gl.uniform1i(u.useRimMask, 0);
            rState.lastUseRimMask = 0;
          }
          if (layer.rimRadius !== rState.lastRimRad) {
            gl.uniform1f(u.rimRadius, layer.rimRadius);
            rState.lastRimRad = layer.rimRadius;
          }
        }
      }

      // Bind damage slot TEXTURE3 only when Destruction Mode is active (avoids 20 redundant activeTexture calls/frame when OFF)
      if (destructionOn) {
        gl.activeTexture(gl.TEXTURE3);
        const dmgTex = this.destruction.getLayerDamageTexture(layer.id);
        if (dmgTex) {
          gl.bindTexture(gl.TEXTURE_2D, dmgTex);
          if (rState.lastUseDamage !== 1) {
            gl.uniform1i(u.useDamage, 1);
            rState.lastUseDamage = 1;
          }
          const internalMode = layer.internalTexture
            ? 1
            : layer.id === "brow_l" || layer.id === "brow_r" || layer.id === "dorsal_fin" || layer.def?.breachCutout
            ? 2
            : 0;
          if (internalMode === 1) {
            gl.activeTexture(gl.TEXTURE4);
            gl.bindTexture(gl.TEXTURE_2D, layer.internalTexture);
          }
          if (rState.lastHasInternal !== internalMode) {
            gl.uniform1i(u.hasInternalTex, internalMode);
            rState.lastHasInternal = internalMode;
          }
        } else if (rState.lastUseDamage !== 0) {
          gl.uniform1i(u.useDamage, 0);
          rState.lastUseDamage = 0;
        }
      } else if (rState.lastUseDamage !== 0) {
        gl.uniform1i(u.useDamage, 0);
        rState.lastUseDamage = 0;
      }

      gl.drawElements(gl.TRIANGLES, layer.mesh.count, gl.UNSIGNED_SHORT, 0);

      // Additive emissive bloom pass for glowing cyan/state eyes
      if (layer.emissive && p.bloom > 0.01) {
        const bloomLocal = mat3LocalPivotInto(
          layer.pivotPx[0],
          layer.pivotPx[1],
          p.tx,
          p.ty,
          p.rot,
          p.sx * 1.24,
          p.sy * 1.24,
          this._tmpBloomLocal
        );
        const parent = layer.parent;
        const bloomWorld = parent
          ? mat3MultiplyInto(parent.worldMat, bloomLocal, this._tmpBloomWorld)
          : bloomLocal;

        if (rState.blendMode !== 1) {
          gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ZERO, gl.ONE);
          rState.blendMode = 1;
        }
        gl.uniformMatrix3fv(u.worldMat, false, bloomWorld);
        const bInt = p.intensity * 0.95;
        const bOp = p.opacity * p.bloom;
        gl.uniform1f(u.intensity, bInt);
        gl.uniform1f(u.opacity, bOp);
        rState.lastIntensity = bInt;
        rState.lastOpacity = bOp;
        gl.uniform1i(u.isBloom, 1);
        rState.lastIsBloom = 1;
        if (rState.lastSuitPattern !== 0.0) {
          gl.uniform1f(u.suitPattern, 0.0);
          rState.lastSuitPattern = 0.0;
        }
        if (rState.lastRimInt !== 0.0) {
          gl.uniform1f(u.rimIntensity, 0.0);
          rState.lastRimInt = 0.0;
        }
        if (rState.lastUseDamage !== 0) {
          gl.uniform1i(u.useDamage, 0);
          rState.lastUseDamage = 0;
        }
        gl.drawElements(gl.TRIANGLES, layer.mesh.count, gl.UNSIGNED_SHORT, 0);
      }
    }

    if (hasDangling) {
      this._drawDanglingRange(danglingList, prevLayerZ, 9999, rState);
    }

    // Phase D4: Render tumbling severed limb debris using existing GPU layer meshes/textures (0 extra VRAM)
    const debrisList = this.destruction?.getSeveredDebris?.();
    if (debrisList && debrisList.length > 0) {
      if (rState.blendMode !== 0) {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        rState.blendMode = 0;
      }
      if (rState.lastUseMask !== 0) {
        gl.uniform1i(u.useMask, 0);
        rState.lastUseMask = 0;
      }
      if (rState.lastIsBloom !== 0) {
        gl.uniform1i(u.isBloom, 0);
        rState.lastIsBloom = 0;
      }
      if (rState.lastBlush !== 0) {
        gl.uniform1f(u.blush, 0.0);
        rState.lastBlush = 0;
      }
      if (rState.lastSuitPattern !== 0.0) {
        gl.uniform1f(u.suitPattern, 0.0);
        rState.lastSuitPattern = 0.0;
      }
      if (rState.lastHipFeather !== 0.0) {
        gl.uniform1f(u.hipSeamFeather, 0.0);
        rState.lastHipFeather = 0.0;
      }
      if (rState.lastCableFade !== 0.0) {
        gl.uniform1f(u.cableRootFade, 0.0);
        rState.lastCableFade = 0.0;
      }
      if (rState.lastRimInt !== 0.0) {
        gl.uniform1f(u.rimIntensity, 0.0);
        rState.lastRimInt = 0.0;
      }
      for (let i = 0; i < debrisList.length; i++) {
        const d = debrisList[i];
        if (d.opacity <= 0.004) continue;
        const partIds =
          Array.isArray(d.renderPartIds) && d.renderPartIds.length > 0 ? d.renderPartIds : [d.partId];
        const dMat = mat3LocalPivotInto(
          d.pivotX,
          d.pivotY,
          d.x - d.pivotX,
          d.y - d.pivotY,
          d.rot,
          1.0,
          1.0,
          this._tmpLocalMat
        );

        for (let pi = 0; pi < partIds.length; pi++) {
          const layer = this.layerMap.get(partIds[pi]);
          if (!layer || !layer.mesh) continue;

          gl.bindVertexArray(layer.mesh.vao);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, layer.texture);
          gl.uniform2f(u.texelSize, layer.invTexW, layer.invTexH);
          gl.uniformMatrix3fv(u.worldMat, false, dMat);
          gl.uniform2f(u.pivotPx, d.pivotX, d.pivotY);
          gl.uniform1i(u.deformMode, 0);
          gl.uniform3f(u.tint, 1.0, 1.0, 1.0);
          gl.uniform1f(u.intensity, 1.0);
          gl.uniform1f(u.opacity, d.opacity);

          gl.activeTexture(gl.TEXTURE3);
          const dmgTex = this.destruction.getLayerDamageTexture(layer.id);
          if (dmgTex) {
            gl.bindTexture(gl.TEXTURE_2D, dmgTex);
            if (rState.lastUseDamage !== 1) {
              gl.uniform1i(u.useDamage, 1);
              rState.lastUseDamage = 1;
            }
            const internalMode = layer.internalTexture
              ? 1
              : layer.id === "brow_l" || layer.id === "brow_r" || layer.def?.breachCutout
              ? 2
              : 0;
            if (internalMode === 1) {
              gl.activeTexture(gl.TEXTURE4);
              gl.bindTexture(gl.TEXTURE_2D, layer.internalTexture);
            }
            if (rState.lastHasInternal !== internalMode) {
              gl.uniform1i(u.hasInternalTex, internalMode);
              rState.lastHasInternal = internalMode;
            }
          } else if (rState.lastUseDamage !== 0) {
            gl.uniform1i(u.useDamage, 0);
            rState.lastUseDamage = 0;
          }
          gl.drawElements(gl.TRIANGLES, layer.mesh.count, gl.UNSIGNED_SHORT, 0);
        }
      }
    }

    gl.bindVertexArray(null);

    // 2D WebGL2 Particle VFX + Active Ballistic/Attached Ordnance pass
    const ordnanceVisuals = this.destruction?.getOrdnanceVisuals?.() || null;
    this.vfx.render(viewProj, ordnanceVisuals);
  }
}

// --- Bundled from live2d/viewer/rig.js ---
/**
 * rig.js — Procedural animation, 2.5D head parallax, anti-side-eye gaze/blink,
 * jaw speech cadence, 9-state expressions (`idle`, `drowsy`, `sleeping`, `thinking`,
 * `working`, `waiting`, `responding`, `done`, `error`), full-suit black-musculature
 * soft-body physics, time-based rest & overheat tiers, and hidden `overload` / `happiness` meters.
 */

const FIXED_PHYSICS_DT = 1 / 120;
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
function evalTorsoDeformInto(px, py, torsoLayer, breath, lean, chestPuff = 0, out) {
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

function evalTorsoDeform(px, py, torsoLayer, breath, lean, chestPuff = 0) {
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

class MechaSharkRig {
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

  // ===========================================================================
  // 3. RisuAI Plugin API v3.0 Host & Interactive Runtime
  // ===========================================================================
  const api = globalThis.Risuai || globalThis.risuai;
  if (!api || typeof api.getRootDocument !== "function") {
    console.error("[agent_companion_live2d_lite] RisuAI Plugin API v3.0 environment not found.");
    return;
  }

  // ---------------------------------------------------------------------------
  // 1. Constants, 5-Step High-DPI Sizing, Theme Palette & Settings
  // ---------------------------------------------------------------------------
  const STORAGE_KEY = "ac_l2d_lite_cfg_v1";
  const DISPLAY_W = 240;
  const DISPLAY_H = 320;
  const FIXED_WEBP_QUALITY = 0.90;

  const SIZE_STEPS = [
    { key: "xs", label: "0.60×", scale: 0.60, w: 390, h: 520 },
    { key: "s",  label: "0.75×", scale: 0.75, w: 480, h: 640 },
    { key: "m",  label: "0.90×", scale: 0.90, w: 540, h: 720 },
    { key: "l",  label: "1.05×", scale: 1.05, w: 600, h: 800 },
    { key: "xl", label: "1.30×", scale: 1.30, w: 720, h: 960 },
  ];

  const RES_MAP = {
    auto:  null,
    low:   { w: 390, h: 520 },
    med:   { w: 480, h: 640 },
    high:  { w: 600, h: 800 },
    ultra: { w: 720, h: 960 },
  };

  const PERF_PRESETS = {
    burst: { label: "간헐 모션", idleMode: "burst",  resPreset: "auto", activeFps: 60, idleFps: 30, losslessFrame: false },
    eco:   { label: "완전 절전", idleMode: "off",    resPreset: "auto", activeFps: 60, idleFps: 0,  losslessFrame: false },
    live:  { label: "상시 재생", idleMode: "always", resPreset: "auto", activeFps: 60, idleFps: 30, losslessFrame: false },
  };

  const STATE_ORDER = [
    "idle",
    "drowsy",
    "sleeping",
    "thinking",
    "working",
    "waiting",
    "responding",
    "done",
    "error",
  ];

  const STATE_LABELS = {
    idle:       "대기",
    drowsy:     "졸림",
    sleeping:   "수면",
    thinking:   "생각 중",
    working:    "작업 중",
    waiting:    "확인 대기",
    responding: "응답 중",
    done:       "완료",
    error:      "오류",
  };

  const THEME_TOKENS = {
    light: {
      bgPanel: "rgba(229, 234, 241, 0.94)",
      bgBubble: "rgba(229, 234, 241, 0.96)",
      borderPanel: "rgba(15, 23, 42, 0.18)",
      textPrimary: "#0f172a",
      accentActive: "#2563eb",
      shadowBubble: "0 8px 22px rgba(15, 23, 42, 0.16)",
      shadowPill: "0 1px 3px rgba(15, 23, 42, 0.14)",
      moveOutline: "rgba(37, 99, 235, 0.78)",
      status: {
        idle: "#64748b",
        drowsy: "#2563eb",
        sleeping: "#4f46e5",
        thinking: "#7c3aed",
        working: "#d97706",
        waiting: "#ca8a04",
        responding: "#0284c7",
        done: "#16a34a",
        error: "#dc2626",
      },
    },
    dark: {
      bgPanel: "rgba(34, 40, 50, 0.94)",
      bgBubble: "rgba(34, 40, 50, 0.96)",
      borderPanel: "rgba(255, 255, 255, 0.18)",
      textPrimary: "#ffffff",
      accentActive: "#3b82f6",
      shadowBubble: "0 8px 22px rgba(0, 0, 0, 0.36)",
      shadowPill: "0 1px 3px rgba(0, 0, 0, 0.30)",
      moveOutline: "rgba(59, 130, 246, 0.78)",
      status: {
        idle: "#9aa2b1",
        drowsy: "#60a5fa",
        sleeping: "#818cf8",
        thinking: "#a78bfa",
        working: "#f59e0b",
        waiting: "#eab308",
        responding: "#38bdf8",
        done: "#22c55e",
        error: "#ef4444",
      },
    },
  };

  // Crisp inline vector SVG icons (UI_GUIDELINES.md: zero emojis)
  const SVG = {
    gripL: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4V11A2 2 0 0 0 5 13H12"/></svg>',
    gripR: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 4V11A2 2 0 0 1 11 13H4"/></svg>',
    move: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l-3 3 3 3"/><path d="M9 5l3-3 3 3"/><path d="M15 19l-3 3-3-3"/><path d="M19 9l3 3-3 3"/><path d="M2 12h20"/><path d="M12 2v20"/></svg>',
    minus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M5 12h14"/></svg>',
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
    peek: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v18h-6"/><path d="M10 17l5-5-5-5"/><path d="M3 12h12"/></svg>',
    restore: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3H3v18h6"/><path d="M14 7l-5 5 5 5"/><path d="M21 12H9"/></svg>',
    gear: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>',
    back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    chevron: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
    chevLeft: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    chevRight: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
    volOn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
    volOff: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
    sun: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    user: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.6-3.6 4.7-5.5 8-5.5s6.4 1.9 8 5.5"/></svg>',
    gauge: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>',
    sparkles: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></svg>',
    chat: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    info: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
    reset: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    upload: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
    download: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>',
  };

  const DEFAULT_CFG = {
    enabled: true,
    theme: "light",
    character: EMBEDDED_DATA.defaultCharacter || "mecha_shark",
    camera: "full",
    scale: 1.05,
    posX: null,
    posY: null,
    gazeFollow: true,
    chatSync: true,
    lipSync: true,
    bubbles: true,
    sfxEnabled: true,
    sfxAlertsOnly: true,
    sfxVolume: 0.38,
    physicsStrength: 1.0,
    eyeGlow: 1.0,
    suitSmooth: 0.78,
    suitPattern: 0.65,
    rimEnabled: true,
    rimIntensity: 0.35,
    autoSleep: true,
    idleMode: "burst",        // "burst" (0Hz sleep + periodic 30fps blink/tail) | "off" (pure 0Hz) | "always"
    resPreset: "auto",
    activeFps: 60,            // 60fps guaranteed target on active motion!
    idleFps: 30,              // 30fps during idle micro-motion bursts or continuous mode
    losslessFrame: false,
    transferMode: "auto",
    retreatStyle: "peek",     // "peek" (부분 숨김) | "hide" (완전 숨김)
    retreatPeekAmount: 0.35,  // 0.15..0.65 visible portion during partial hide
    autoHideAfterReply: true, // After responding -> done, auto-retreat so user can read output
    autoHideDelaySec: 2.5,
    variants: {},             // Active skin variant per character (e.g. { mecha_shark: "variation" })
    mobileTunedV13: false,
    v13Migrated: true,
  };

  let cfg = { ...DEFAULT_CFG };

  async function loadSettings() {
    try {
      const raw = await api.pluginStorage?.getItem?.(STORAGE_KEY);
      if (raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === "object") {
          cfg = { ...DEFAULT_CFG, ...parsed };
          if (!parsed.v13Migrated) {
            cfg.idleMode = "burst";
            cfg.activeFps = 60;
            cfg.idleFps = 30;
            cfg.retreatStyle = parsed.retreatStyle === "hide" ? "hide" : "peek";
            cfg.autoHideAfterReply = true;
            cfg.v13Migrated = true;
          }
        }
      }
    } catch (_) {}
    if (cfg.theme !== "light" && cfg.theme !== "dark") cfg.theme = "light";
    if (!["burst", "off", "always"].includes(cfg.idleMode)) cfg.idleMode = "burst";
    if (!["peek", "hide"].includes(cfg.retreatStyle)) cfg.retreatStyle = "peek";
    if (!RES_MAP.hasOwnProperty(cfg.resPreset)) cfg.resPreset = "auto";
    if (!cfg.variants || typeof cfg.variants !== "object") cfg.variants = {};
  }

  let saveTimer = null;
  function saveSettingsSoon() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveSettings();
    }, 240);
  }

  async function saveSettings() {
    try {
      await api.pluginStorage?.setItem?.(STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

  await loadSettings();

  function getTheme() {
    return cfg.theme === "dark" ? THEME_TOKENS.dark : THEME_TOKENS.light;
  }

  function findNearestSizeStep(scale) {
    const s = Number(scale) || 1.05;
    let best = SIZE_STEPS[0];
    let bestDiff = Infinity;
    for (const step of SIZE_STEPS) {
      const d = Math.abs(step.scale - s);
      if (d < bestDiff) {
        bestDiff = d;
        best = step;
      }
    }
    return best;
  }

  function resolveTargetRenderDims() {
    if (cfg.resPreset !== "auto" && RES_MAP[cfg.resPreset]) {
      return { ...RES_MAP[cfg.resPreset] };
    }
    const step = findNearestSizeStep(cfg.scale);
    return { w: step.w, h: step.h };
  }

  function detectPerfPreset() {
    for (const [key, p] of Object.entries(PERF_PRESETS)) {
      if (
        cfg.idleMode === p.idleMode &&
        cfg.resPreset === p.resPreset &&
        Number(cfg.activeFps) === p.activeFps &&
        (p.idleMode === "off" || Number(cfg.idleFps) === p.idleFps) &&
        Boolean(cfg.losslessFrame) === Boolean(p.losslessFrame)
      ) {
        return key;
      }
    }
    return "custom";
  }

  const SUPPORTS_WEBP_ENCODE = (() => {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 2;
      return c.toDataURL("image/webp").startsWith("data:image/webp");
    } catch (_) {
      return false;
    }
  })();

  // ---------------------------------------------------------------------------
  // 2. Zero-Retention Embedded + Device-Local Asset & External Skin Store (OOM Safe)
  //    Uses risuai.getLocalPluginStorage() so assets & skins NEVER bloat RisuAI DB!
  // ---------------------------------------------------------------------------
  const IS_REMOTE_ASSET_MODE = EMBEDDED_DATA.mode === "remote";
  const ASSET_INDEX_KEY = "ac_l2d_lite_asset_index_v1";
  const assetPackKeyFor = (charId) => `ac_l2d_lite_asset_pack_v1_${charId}`;
  const SKIN_INDEX_KEY = "ac_l2d_lite_skin_index_v1";
  const skinKeyFor = (charId, skinId) => `ac_l2d_lite_skin_v1_${charId}_${skinId}`;
  let localSkinStore = null;
  let assetIndex = {}; // { [charId]: { id, label, version, kb } }
  const assetBusyMap = {}; // { [charId]: true }
  let skinIndex = []; // [{ id, label, character }]
  const activeSkinPackCache = new Map(); // `${charId}::${skinId}` -> parsed pack (active char only)

  function getAllCharacters() {
    const list = EMBEDDED_DATA.characters.map((c) => ({ ...c, isCustom: false }));
    const seen = new Set(list.map((c) => c.id));
    for (const [id, entry] of Object.entries(assetIndex)) {
      if (!entry || seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        label: entry.label || id,
        file: null,
        version: entry.version || "",
        kb: entry.kb || 0,
        isCustom: true,
      });
    }
    return list;
  }

  function getCharMeta(charId) {
    return getAllCharacters().find((c) => c.id === charId) || null;
  }

  function isCharInstalled(charId) {
    if (!IS_REMOTE_ASSET_MODE && EMBEDDED_DATA.packs[charId]) return true;
    return Boolean(assetIndex[charId]);
  }

  function hasCharUpdate(charId) {
    if (!IS_REMOTE_ASSET_MODE || !assetIndex[charId]) return false;
    const builtIn = EMBEDDED_DATA.characters.find((c) => c.id === charId);
    return Boolean(builtIn?.version && assetIndex[charId].version && assetIndex[charId].version !== builtIn.version);
  }

  function getInstalledCharIds() {
    return getAllCharacters().map((c) => c.id).filter((id) => isCharInstalled(id));
  }

  async function ensureSkinStore() {
    if (localSkinStore) return localSkinStore;
    try {
      if (typeof api.getLocalPluginStorage === "function") {
        const ls = await api.getLocalPluginStorage();
        if (ls && typeof ls.getItem === "function" && typeof ls.setItem === "function") {
          localSkinStore = ls;
          return localSkinStore;
        }
      }
    } catch (_) {}
    localSkinStore = api.pluginStorage || null;
    return localSkinStore;
  }

  async function loadAssetIndex() {
    if (!IS_REMOTE_ASSET_MODE) return;
    try {
      const store = await ensureSkinStore();
      const raw = await store?.getItem?.(ASSET_INDEX_KEY);
      if (raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          assetIndex = parsed;
          return;
        }
      }
    } catch (_) {}
    assetIndex = {};
  }

  async function saveAssetIndex() {
    if (!IS_REMOTE_ASSET_MODE) return;
    try {
      const store = await ensureSkinStore();
      await store?.setItem?.(ASSET_INDEX_KEY, JSON.stringify(assetIndex));
    } catch (_) {}
  }

  async function loadLocalAssetPack(charId) {
    if (!IS_REMOTE_ASSET_MODE && EMBEDDED_DATA.packs[charId]) return EMBEDDED_DATA.packs[charId];
    try {
      const store = await ensureSkinStore();
      const raw = await store?.getItem?.(assetPackKeyFor(charId));
      if (!raw) return null;
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && parsed.manifest && parsed.assets && typeof parsed.assets === "object") {
        return parsed;
      }
    } catch (_) {}
    return null;
  }

  async function saveLocalAssetPack(pack) {
    if (
      !pack ||
      typeof pack !== "object" ||
      !pack.manifest ||
      !Array.isArray(pack.manifest.layers) ||
      !pack.manifest.canvas ||
      !pack.assets ||
      typeof pack.assets !== "object"
    ) {
      throw new Error("올바른 캐릭터 에셋 팩 형식이 아닙니다.");
    }
    const rawId = String(pack.id || pack.manifest.id || "").trim().toLowerCase();
    const charId = rawId.replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    if (!charId) {
      throw new Error("캐릭터 ID가 비어 있습니다.");
    }
    const builtIn = EMBEDDED_DATA.characters.find((c) => c.id === charId) || null;
    const cleanPack = {
      format: "agent-companion-asset-pack-v1",
      id: charId,
      label: String(pack.label || builtIn?.label || charId).trim().slice(0, 32) || charId,
      version: String(pack.version || builtIn?.version || "custom"),
      manifest: pack.manifest,
      assets: pack.assets,
    };
    const serialized = JSON.stringify(cleanPack);
    const store = await ensureSkinStore();
    if (!store) throw new Error("로컬 저장소를 사용할 수 없습니다.");
    await store.setItem(assetPackKeyFor(charId), serialized);
    assetIndex[charId] = {
      id: charId,
      label: cleanPack.label,
      version: cleanPack.version,
      kb: Math.round(serialized.length / 1024),
      isCustom: !builtIn,
    };
    await saveAssetIndex();
    return cleanPack;
  }

  async function deleteLocalAssetPack(charId) {
    if (!IS_REMOTE_ASSET_MODE && !assetIndex[charId]?.isCustom) return;
    try {
      const store = await ensureSkinStore();
      await store?.removeItem?.(assetPackKeyFor(charId));
    } catch (_) {}
    delete assetIndex[charId];
    delete EMBEDDED_DATA.packs[charId];
    await saveAssetIndex();
  }

  async function fetchJsonWithFallback(url) {
    let lastErr = null;
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (res && res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res?.status || "error"}`);
    } catch (err) {
      lastErr = err;
    }
    try {
      if (typeof api.nativeFetch === "function") {
        const res = await api.nativeFetch(url, { method: "GET" });
        if (res && res.ok) return await res.json();
        lastErr = new Error(`nativeFetch HTTP ${res?.status || "error"}`);
      }
    } catch (err) {
      lastErr = err;
    }
    throw lastErr || new Error("다운로드에 실패했습니다.");
  }

  async function downloadCharacterAssetPack(charId) {
    const meta = getCharMeta(charId);
    if (!meta || !meta.file) throw new Error("다운로드할 에셋 정보를 찾을 수 없습니다.");
    if (assetBusyMap[charId]) return null;
    assetBusyMap[charId] = true;
    if (uiBuilt) syncSettingsUI();
    try {
      const base = EMBEDDED_DATA.assetBaseUrl || "";
      const url = `${base}${meta.file}${meta.version ? `?v=${encodeURIComponent(meta.version)}` : ""}`;
      const pack = await fetchJsonWithFallback(url);
      return await saveLocalAssetPack(pack);
    } finally {
      delete assetBusyMap[charId];
      if (uiBuilt) syncSettingsUI();
    }
  }

  async function loadSkinIndex() {
    try {
      const store = await ensureSkinStore();
      const raw = await store?.getItem?.(SKIN_INDEX_KEY);
      if (raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(parsed)) {
          skinIndex = parsed.filter((s) => s && typeof s.id === "string" && typeof s.character === "string");
          return;
        }
      }
    } catch (_) {}
    skinIndex = [];
  }

  async function saveSkinIndex() {
    try {
      const store = await ensureSkinStore();
      await store?.setItem?.(SKIN_INDEX_KEY, JSON.stringify(skinIndex));
    } catch (_) {}
  }

  async function loadSkinPackData(charId, skinId) {
    const cacheKey = `${charId}::${skinId}`;
    if (activeSkinPackCache.has(cacheKey)) return activeSkinPackCache.get(cacheKey);
    try {
      const store = await ensureSkinStore();
      const raw = await store?.getItem?.(skinKeyFor(charId, skinId));
      if (!raw) return null;
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && parsed.layers && typeof parsed.layers === "object") {
        activeSkinPackCache.set(cacheKey, parsed);
        return parsed;
      }
    } catch (_) {}
    return null;
  }

  async function saveImportedSkinPack(pack) {
    const charId = String(pack.character || currentCharId).trim().toLowerCase();
    const skinId = String(pack.id || "custom").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "custom";
    const label = String(pack.label || skinId).trim().slice(0, 28) || skinId;
    const cleanPack = {
      format: "agent-companion-skin-v1",
      id: skinId,
      label,
      character: charId,
      layers: pack.layers,
    };
    const store = await ensureSkinStore();
    if (!store) throw new Error("로컬 저장소를 사용할 수 없습니다.");
    await store.setItem(skinKeyFor(charId, skinId), JSON.stringify(cleanPack));
    activeSkinPackCache.set(`${charId}::${skinId}`, cleanPack);
    const existingIdx = skinIndex.findIndex((s) => s.character === charId && s.id === skinId);
    const meta = { id: skinId, label, character: charId };
    if (existingIdx >= 0) skinIndex[existingIdx] = meta;
    else skinIndex.push(meta);
    await saveSkinIndex();
    return meta;
  }

  async function deleteImportedSkinPack(charId, skinId) {
    try {
      const store = await ensureSkinStore();
      await store?.removeItem?.(skinKeyFor(charId, skinId));
    } catch (_) {}
    activeSkinPackCache.delete(`${charId}::${skinId}`);
    skinIndex = skinIndex.filter((s) => !(s.character === charId && s.id === skinId));
    await saveSkinIndex();
    if (cfg.variants[charId] === skinId) {
      cfg.variants[charId] = "standard";
      await saveSettings();
    }
  }

  function escHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function syncExternalVariantsToEngine(charId) {
    activeSkinPackCache.clear();
    const entries = skinIndex.filter((s) => s.character === charId);
    const list = [];
    for (const meta of entries) {
      const pack = await loadSkinPackData(charId, meta.id);
      if (!pack || !pack.layers) continue;
      const layerUrls = {};
      for (const layerId of Object.keys(pack.layers)) {
        layerUrls[layerId] = `skin://${charId}/${meta.id}/${layerId}`;
      }
      list.push({ id: meta.id, label: meta.label || meta.id, layers: layerUrls });
    }
    engine.setExternalVariants(list);
    return list;
  }

    await loadAssetIndex();
    if (!getCharMeta(cfg.character)) {
      cfg.character = EMBEDDED_DATA.defaultCharacter || EMBEDDED_DATA.characters[0]?.id || "mecha_shark";
    }
    await loadSkinIndex();

  function base64ToBlob(b64, mime = "image/webp") {
    const bin = atob(b64);
    const len = bin.length;
    const u8 = new Uint8Array(len);
    for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: mime });
  }

  async function loadEmbeddedAssetBlob(url) {
    if (url.startsWith("skin://")) {
      const parts = url.slice("skin://".length).split("/");
      if (parts.length < 3) throw new Error(`Invalid skin URL: ${url}`);
      const [charId, skinId, layerId] = parts;
      const pack = await loadSkinPackData(charId, skinId);
      const entry = pack?.layers?.[layerId];
      if (!entry || !entry.b64) throw new Error(`Missing skin layer: ${charId}/${skinId}/${layerId}`);
      return base64ToBlob(entry.b64, entry.mime || "image/webp");
    }
    const stripped = url.slice("embedded://".length);
    const slash = stripped.indexOf("/");
    if (slash < 0) throw new Error(`Invalid embedded URL: ${url}`);
    const charId = stripped.slice(0, slash);
    const relFile = stripped.slice(slash + 1);
    const b64 = EMBEDDED_DATA.packs[charId]?.assets?.[relFile];
    if (!b64) throw new Error(`Missing embedded asset: ${charId}/${relFile}`);
    return base64ToBlob(b64, "image/webp");
  }

  // ---------------------------------------------------------------------------
  // 3. Floating Companion Overlay + Bottom Corner Move Grips + Edge Restore Tab
  // ---------------------------------------------------------------------------
  const rootDoc = await api.getRootDocument();
  if (!rootDoc) {
    console.warn("[agent_companion_live2d_lite] mainDom permission denied; plugin inactive.");
    return;
  }
  const rootBody = (await rootDoc.querySelector("body")) || rootDoc;

  const vpProbeEl = await rootDoc.createElement("div");
  await vpProbeEl.setStyleAttribute(
    "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;visibility:hidden;z-index:-1;"
  );
  await rootBody.appendChild(vpProbeEl);

  let viewportW = 1280;
  let viewportH = 720;
  async function refreshViewport() {
    try {
      const r = await vpProbeEl.getBoundingClientRect();
      if (r && r.width > 180 && r.height > 180) {
        viewportW = r.width;
        viewportH = r.height;
      }
    } catch (_) {}
  }
  await refreshViewport();

  const isMobileEnv = () =>
    viewportW < 640 ||
    (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches && viewportW < 900);

  if (isMobileEnv() && !cfg.mobileTunedV13) {
    cfg.mobileTunedV13 = true;
    cfg.scale = 0.75; // 0.75x -> crisp 480x640 matched resolution
    cfg.idleMode = "burst";
    cfg.activeFps = 60;
    cfg.idleFps = 30;
    cfg.gazeFollow = false;
    cfg.autoHideAfterReply = true;
    await saveSettings();
  }

  function getPetDims() {
    const s = Math.max(0.55, Math.min(1.6, Number(cfg.scale) || 1.05));
    return { w: Math.round(DISPLAY_W * s), h: Math.round(DISPLAY_H * s) };
  }

  function clampPosition(px, py, allowOffEdge = false) {
    const { w, h } = getPetDims();
    // During active drag, allow pushing up to ~48% off-screen so half-chest can cross edge to trigger hide
    const edgeOver = allowOffEdge ? 0.48 : 0.22;
    const minX = -Math.round(w * edgeOver);
    const maxX = Math.max(minX, viewportW - Math.round(w * (1 - edgeOver)));
    const minY = -Math.round(h * 0.14);
    const maxY = Math.max(minY, viewportH - Math.round(h * 0.72));
    return {
      x: Math.round(Math.max(minX, Math.min(maxX, px))),
      y: Math.round(Math.max(minY, Math.min(maxY, py))),
    };
  }

  function getDefaultPos() {
    const { w, h } = getPetDims();
    return clampPosition(viewportW - w - 14, viewportH - h - 8);
  }

  let pos =
    typeof cfg.posX === "number" && typeof cfg.posY === "number"
      ? clampPosition(cfg.posX, cfg.posY)
      : getDefaultPos();

  // Saved visible position to restore cleanly from edge peek/hide
  let savedVisiblePos = { ...pos };
  let retreatStage = "visible"; // "visible" | "peek" | "hide"
  let retreatEdge = "right";    // "left" | "right"
  let restoreGlideTimer = null;
  let restoreGlideActive = false;

  const petEl = await rootDoc.createElement("div");
  await petEl.setAttribute("x-ac-l2d", "root");
  await petEl.setStyleAttribute(
    `position:fixed;left:0;top:0;width:${getPetDims().w}px;height:${getPetDims().h}px;z-index:940;` +
      `pointer-events:auto;user-select:none;-webkit-user-select:none;touch-action:none;` +
      `will-change:transform;contain:layout style;cursor:pointer;border-radius:12px;`
  );

  const frameEl = await rootDoc.createElement("div");
  await frameEl.setAttribute("x-ac-l2d", "frame");
  await frameEl.setStyleAttribute(
    "position:absolute;inset:0;background-size:contain;background-position:center bottom;background-repeat:no-repeat;" +
      "pointer-events:none;contain:layout style paint;backface-visibility:hidden;"
  );
  await petEl.appendChild(frameEl);

  // ALWAYS-VISIBLE Top-Right Settings Gear Button (click-only + ghost-click guard!)
  const gearSize = isMobileEnv() ? 32 : 30;
  const gearBtn = await rootDoc.createElement("div");
  await gearBtn.setAttribute("x-ac-l2d", "gear");
  await gearBtn.setStyleAttribute(
    `position:absolute;top:6px;right:6px;width:${gearSize}px;height:${gearSize}px;border-radius:9px;` +
      `display:flex;align-items:center;justify-content:center;cursor:pointer;z-index:18;` +
      `opacity:0.72;pointer-events:auto;transition:opacity 150ms ease;`
  );
  await gearBtn.setInnerHTML(SVG.gear);
  await petEl.appendChild(gearBtn);

  // Secondary Hover / Unlock Toolbar (Size − / + · Peek/Hide)
  const toolbarEl = await rootDoc.createElement("div");
  await toolbarEl.setAttribute("x-ac-l2d", "toolbar");
  await toolbarEl.setStyleAttribute(
    `position:absolute;top:6px;right:${gearSize + 10}px;display:flex;gap:2px;align-items:center;` +
      `padding:2px;border-radius:9px;z-index:17;opacity:0;pointer-events:none;transition:opacity 150ms ease;`
  );

  const makeToolBtn = async (key, svgHtml, cursor = "pointer") => {
    const btn = await rootDoc.createElement("div");
    await btn.setAttribute("x-ac-l2d", key);
    await btn.setStyleAttribute(
      `width:26px;height:26px;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:${cursor};`
    );
    await btn.setInnerHTML(svgHtml);
    await toolbarEl.appendChild(btn);
    return btn;
  };

  const shrinkBtn = await makeToolBtn("shrink", SVG.minus, "pointer");
  const growBtn = await makeToolBtn("grow", SVG.plus, "pointer");
  const peekBtn = await makeToolBtn("peek", SVG.peek, "pointer");
  await petEl.appendChild(toolbarEl);

  // Thin translucent L-shaped bottom-left (└) & bottom-right (┘) corner move grips
  const gripHit = isMobileEnv() ? 30 : 26;
  const makeBottomGrip = async (key, sideCss, svgHtml) => {
    const el = await rootDoc.createElement("div");
    await el.setAttribute("x-ac-l2d", key);
    const justify = sideCss === "left" ? "flex-start" : "flex-end";
    await el.setStyleAttribute(
      `position:absolute;bottom:2px;${sideCss}:2px;width:${gripHit}px;height:${gripHit}px;padding:3px;` +
        `box-sizing:border-box;display:flex;align-items:flex-end;justify-content:${justify};` +
        `background:transparent;border:none;cursor:grab;z-index:17;` +
        `opacity:0.52;pointer-events:auto;filter:drop-shadow(0 1px 2px rgba(0,0,0,0.42));` +
        `transition:opacity 140ms ease;`
    );
    await el.setInnerHTML(svgHtml);
    await petEl.appendChild(el);
    return el;
  };
  const moveGripL = await makeBottomGrip("grip-l", "left", SVG.gripL);
  const moveGripR = await makeBottomGrip("grip-r", "right", SVG.gripR);

  const sizeBadgeEl = await rootDoc.createElement("div");
  await sizeBadgeEl.setAttribute("x-ac-l2d", "size-badge");
  await sizeBadgeEl.setStyleAttribute(
    "position:absolute;left:8px;top:8px;padding:3px 8px;border-radius:7px;" +
      "font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;pointer-events:none;" +
      "z-index:18;opacity:0;visibility:hidden;transition:opacity 140ms ease;white-space:nowrap;"
  );
  await petEl.appendChild(sizeBadgeEl);

  const bubbleEl = await rootDoc.createElement("div");
  await bubbleEl.setAttribute("x-ac-l2d", "bubble");
  await bubbleEl.setStyleAttribute(
    "position:absolute;left:50%;bottom:97%;transform:translateX(-50%);" +
      "max-width:230px;width:max-content;padding:7px 12px;border-radius:10px;" +
      "font-size:12.5px;font-weight:500;line-height:1.42;text-align:left;word-break:keep-all;" +
      "display:inline-flex;align-items:center;gap:7px;pointer-events:none;" +
      "opacity:0;visibility:hidden;transition:opacity 160ms ease;z-index:14;"
  );
  const bubbleDotEl = await rootDoc.createElement("span");
  await bubbleDotEl.setStyleAttribute("width:7px;height:7px;border-radius:999px;flex-shrink:0;display:inline-block;");
  const bubbleTextEl = await rootDoc.createElement("span");
  await bubbleEl.appendChild(bubbleDotEl);
  await bubbleEl.appendChild(bubbleTextEl);
  await petEl.appendChild(bubbleEl);

  await rootBody.appendChild(petEl);

  // Slim Edge Restore Tab (visible ONLY in `hide` mode — 1 tap pops companion back out!)
  const edgeTabEl = await rootDoc.createElement("div");
  await edgeTabEl.setAttribute("x-ac-l2d", "edge-tab");
  await edgeTabEl.setStyleAttribute(
    "position:fixed;bottom:28px;right:0;width:28px;height:56px;border-radius:10px 0 0 10px;" +
      "display:none;flex-direction:column;align-items:center;justify-content:center;gap:5px;" +
      "cursor:pointer;z-index:945;pointer-events:auto;user-select:none;opacity:0.86;transition:opacity 140ms ease;"
  );
  const edgeTabDotEl = await rootDoc.createElement("span");
  await edgeTabDotEl.setStyleAttribute("width:7px;height:7px;border-radius:999px;display:block;");
  const edgeTabIconEl = await rootDoc.createElement("span");
  await edgeTabIconEl.setStyleAttribute("display:flex;align-items:center;justify-content:center;");
  await edgeTabIconEl.setInnerHTML(SVG.chevLeft);
  await edgeTabEl.appendChild(edgeTabDotEl);
  await edgeTabEl.appendChild(edgeTabIconEl);
  await rootBody.appendChild(edgeTabEl);

  // Compact First-Run Setup Pill (shown ONLY when 0 character packs are installed locally)
  const setupCardEl = await rootDoc.createElement("div");
  await setupCardEl.setAttribute("x-ac-l2d", "setup-card");
  await setupCardEl.setStyleAttribute(
    "position:fixed;right:16px;bottom:20px;padding:9px 13px;border-radius:11px;" +
      "display:none;align-items:center;gap:8px;cursor:pointer;z-index:946;" +
      "pointer-events:auto;user-select:none;font-size:12.5px;font-weight:600;" +
      'font-family:"Pretendard",system-ui,-apple-system,"Segoe UI","Malgun Gothic",sans-serif;'
  );
  await setupCardEl.setInnerHTML(`${SVG.download}<span>캐릭터 에셋 다운로드</span>`);
  await rootBody.appendChild(setupCardEl);

  let rig = null;

  async function syncSetupCardUI() {
    if (unloaded) return;
    const needSetup = IS_REMOTE_ASSET_MODE && cfg.enabled && !modelLoaded && getInstalledCharIds().length === 0;
    try {
      await setupCardEl.setStyle("display", needSetup ? "inline-flex" : "none");
      if (needSetup) {
        await petEl.setStyle("display", "none");
        await edgeTabEl.setStyle("display", "none");
      }
    } catch (_) {}
  }

  async function applyFloatingTheme() {
    const t = getTheme();
    const curSt = rig?.stateName || "idle";
    try {
      await Promise.all([
        gearBtn.setStyle("background", t.bgPanel),
        gearBtn.setStyle("border", `1px solid ${t.borderPanel}`),
        gearBtn.setStyle("boxShadow", t.shadowPill),
        gearBtn.setStyle("color", t.textPrimary),
        toolbarEl.setStyle("background", t.bgPanel),
        toolbarEl.setStyle("border", `1px solid ${t.borderPanel}`),
        toolbarEl.setStyle("boxShadow", t.shadowPill),
        toolbarEl.setStyle("color", t.textPrimary),
        moveGripL.setStyle("color", cfg.theme === "dark" ? "rgba(241, 245, 249, 0.92)" : "rgba(248, 250, 252, 0.94)"),
        moveGripR.setStyle("color", cfg.theme === "dark" ? "rgba(241, 245, 249, 0.92)" : "rgba(248, 250, 252, 0.94)"),
        sizeBadgeEl.setStyle("background", t.bgBubble),
        sizeBadgeEl.setStyle("border", `1px solid ${t.borderPanel}`),
        sizeBadgeEl.setStyle("color", t.textPrimary),
        sizeBadgeEl.setStyle("boxShadow", t.shadowPill),
        bubbleEl.setStyle("background", t.bgBubble),
        bubbleEl.setStyle("border", `1px solid ${t.borderPanel}`),
        bubbleEl.setStyle("color", t.textPrimary),
        bubbleEl.setStyle("boxShadow", t.shadowBubble),
        edgeTabEl.setStyle("background", t.bgBubble),
        edgeTabEl.setStyle("border", `1px solid ${t.borderPanel}`),
        edgeTabEl.setStyle("color", t.textPrimary),
        edgeTabEl.setStyle("boxShadow", t.shadowBubble),
        edgeTabDotEl.setStyle("background", t.status[curSt] || t.status.idle),
        setupCardEl.setStyle("background", t.bgBubble),
        setupCardEl.setStyle("border", `1px solid ${t.borderPanel}`),
        setupCardEl.setStyle("color", t.textPrimary),
        setupCardEl.setStyle("boxShadow", t.shadowBubble),
      ]);
    } catch (_) {}
  }
  await applyFloatingTheme();

  // ---------------------------------------------------------------------------
  // 4. Offscreen WebGL2 Engine + Rig + SFX (Low-VRAM, Real-Time Sub-Stepping)
  // ---------------------------------------------------------------------------
  let initDims = resolveTargetRenderDims();
  let renderW = initDims.w;
  let renderH = initDims.h;

  const glHost = document.createElement("div");
  glHost.style.cssText =
    `position:fixed;left:-9999px;top:-9999px;width:${renderW}px;height:${renderH}px;` +
    `pointer-events:none;overflow:hidden;`;
  const glCanvas = document.createElement("canvas");
  glCanvas.width = renderW;
  glCanvas.height = renderH;
  glCanvas.style.cssText = "width:100%;height:100%;display:block;";
  glCanvas.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: renderW,
    height: renderH,
    right: renderW,
    bottom: renderH,
  });
  glHost.appendChild(glCanvas);
  document.body.appendChild(glHost);

  const sfx = new MechaSharkSFX();
  function syncSfxMode() {
    sfx.setMode(!cfg.sfxEnabled ? "mute" : cfg.sfxAlertsOnly ? "alerts" : "all");
  }
  syncSfxMode();
  sfx.setVolume(cfg.sfxVolume);

  const engine = new WebGL2RigEngine(glCanvas);
  engine.setCustomImageLoader(loadEmbeddedAssetBlob);

  engine.resize = () => {
    engine._needsResize = false;
    engine._canvasRect = {
      left: 0,
      top: 0,
      width: renderW,
      height: renderH,
      right: renderW,
      bottom: renderH,
    };
    if (glCanvas.width !== renderW || glCanvas.height !== renderH) {
      glCanvas.width = renderW;
      glCanvas.height = renderH;
    }
    engine.gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  };

  let modelLoaded = false;
  let currentCharId = cfg.character;
  let effectiveTransfer = "bg";
  let unloaded = false;
  let settingsOpen = false;
  let settingsOpenedAt = 0;
  let uiBuilt = false;
  let activeSubpage = null;
  let glContextLost = false;
  let glRecovering = false;
  let lastTx = NaN;
  let lastTy = NaN;
  let appliedBoxSig = "";
  let cachedPetRect = null;
  let cachedPetRectAt = 0;

  function applyCanvasResolution() {
    const dims = resolveTargetRenderDims();
    renderW = Math.max(240, Math.round(dims.w));
    renderH = Math.max(320, Math.round(dims.h));
    glHost.style.width = renderW + "px";
    glHost.style.height = renderH + "px";
    engine._needsResize = true;
    engine.resize();
  }

  async function syncPetBoxSize() {
    const { w, h } = getPetDims();
    const sig = `${w}x${h}`;
    if (sig === appliedBoxSig) return;
    appliedBoxSig = sig;
    cachedPetRect = null;
    try {
      await Promise.all([petEl.setStyle("width", w + "px"), petEl.setStyle("height", h + "px")]);
    } catch (_) {}
  }

  async function getPetRectCached(force = false) {
    const now = performance.now();
    if (!force && cachedPetRect && now - cachedPetRectAt < 450) return cachedPetRect;
    try {
      const r = await petEl.getBoundingClientRect();
      if (r && r.width > 10 && r.height > 10) {
        cachedPetRect = r;
        cachedPetRectAt = now;
        return r;
      }
    } catch (_) {}
    const { w, h } = getPetDims();
    return { left: pos.x, top: pos.y, width: w, height: h, right: pos.x + w, bottom: pos.y + h };
  }

  async function detectBgUrlSupport() {
    if (cfg.transferMode === "bg") {
      effectiveTransfer = "bg";
      return;
    }
    if (cfg.transferMode === "img") {
      effectiveTransfer = "img";
      return;
    }
    try {
      const tiny = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
      await frameEl.setStyle("backgroundImage", `url("${tiny}")`);
      const got = await frameEl.getStyle?.("backgroundImage");
      effectiveTransfer = got && String(got).includes("data:image") ? "bg" : "img";
    } catch (_) {
      effectiveTransfer = "img";
    }
  }

  function applyEngineVisualSettings() {
    engine.suitSmooth = Number(cfg.suitSmooth ?? 0.78);
    engine.suitPattern = Number(cfg.suitPattern ?? 0.65);
    engine.rimEnabled = Boolean(cfg.rimEnabled);
    engine.rimIntensity = Number(cfg.rimIntensity ?? 0.35);
    engine.setRetreatPeekAmount?.(Math.max(0.15, Math.min(0.65, Number(cfg.retreatPeekAmount ?? 0.35))));
    if (rig) {
      rig.overrides.physicsStrength = Number(cfg.physicsStrength ?? 1.0);
      rig.overrides.eyeGlow = Number(cfg.eyeGlow ?? 1.0);
    }
  }

  function parseColorRgb(str) {
    if (!str || typeof str !== "string") return null;
    const s = str.trim();
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [
        parseInt(h.slice(0, 2), 16) / 255,
        parseInt(h.slice(2, 4), 16) / 255,
        parseInt(h.slice(4, 6), 16) / 255,
      ];
    }
    const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
    if (rgb) {
      return [
        Math.max(0, Math.min(1, parseFloat(rgb[1]) / 255)),
        Math.max(0, Math.min(1, parseFloat(rgb[2]) / 255)),
        Math.max(0, Math.min(1, parseFloat(rgb[3]) / 255)),
      ];
    }
    return null;
  }

  async function syncThemeRimColor() {
    try {
      if (typeof api.getColorScheme !== "function") return;
      const res = await api.getColorScheme();
      const sc = res?.scheme;
      if (!sc || typeof sc !== "object") return;
      const bg = parseColorRgb(sc.bgcolor) || parseColorRgb(sc.darkbg);
      const accent =
        parseColorRgb(sc.selected) ||
        parseColorRgb(sc.borderc) ||
        parseColorRgb(sc.textcolor2) ||
        parseColorRgb(sc.textcolor);
      let r = 0.48, g = 0.58, b = 0.74;
      if (accent && bg) {
        r = accent[0] * 0.65 + bg[0] * 0.35;
        g = accent[1] * 0.65 + bg[1] * 0.35;
        b = accent[2] * 0.65 + bg[2] * 0.35;
      } else if (accent) {
        [r, g, b] = accent;
      } else if (bg) {
        [r, g, b] = bg;
      }
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const lift = lum < 0.35 ? 0.35 - lum : 0;
      engine.setAmbientRimColor(
        Math.min(1, r + lift * 0.9),
        Math.min(1, g + lift * 0.95),
        Math.min(1, b + lift * 1.05),
        0.52
      );
    } catch (_) {}
  }

  async function loadCharacter(charId) {
    const pack = await loadLocalAssetPack(charId);
    if (!pack) {
      await syncSetupCardUI();
      if (uiBuilt) syncSettingsUI();
      return false;
    }
    // Keep only the active character pack in memory in remote mode (mobile OOM safety)
    if (IS_REMOTE_ASSET_MODE) {
      for (const k of Object.keys(EMBEDDED_DATA.packs)) {
        if (k !== charId) delete EMBEDDED_DATA.packs[k];
      }
      EMBEDDED_DATA.packs[charId] = pack;
    }
    modelLoaded = false;
    currentCharId = charId;
    cfg.character = charId;

    const manifestClone = JSON.parse(JSON.stringify(pack.manifest));
    await engine.loadManifest(manifestClone, `embedded://${charId}/`);
    await syncExternalVariantsToEngine(charId);
    const savedVar = cfg.variants?.[charId];
    if (savedVar && savedVar !== "standard" && engine.getVariants()?.[savedVar]) {
      await engine.setVariant(savedVar);
    }
    applyCanvasResolution();

    const prevState = rig?.stateName || "idle";
    rig = new MechaSharkRig(engine, engine.manifest, {
      onSfx: (eventName, meta) => {
        if (cfg.sfxEnabled) sfx.play(eventName, meta);
      },
      onAutoStateChange: (nextState) => {
        syncEdgeTabDot();
        if (uiBuilt) syncSettingsUI();
        if (nextState === "drowsy") showBubble("졸리다…", 2200, "drowsy");
        else if (nextState === "sleeping") showBubble("Zzz…", 2200, "sleeping");
        wakeLoop(1100);
      },
    });

    engine.onRetreatHopLand = (edge, strength) => {
      rig?.triggerHopLanding(edge, strength);
    };
    engine.onRetreatSettled = (mode) => {
      if (mode === "hide" && retreatStage === "hide") {
        petEl.setStyle("display", "none").catch?.(() => {});
        syncEdgeTabUI();
      }
    };

    const camKey = engine.manifest.cameraPresets?.[cfg.camera] ? cfg.camera : "full";
    cfg.camera = camKey;
    engine.setCameraPreset(camKey, true);
    applyEngineVisualSettings();

    if (engine.manifest.states?.[prevState]) {
      rig.setState(prevState, { forceEffects: false });
    }
    if (retreatStage === "peek") {
      setCornerGripsVisible(false);
      rig.setRetreatPeek(true, retreatEdge);
      engine.setRetreatPose("peek", retreatEdge, { immediate: true });
    } else if (retreatStage === "hide") {
      setCornerGripsVisible(false);
      engine.setRetreatPose("hide", retreatEdge, { immediate: true });
    } else {
      setCornerGripsVisible(true);
      engine.setRetreatPose("visible", retreatEdge, { immediate: true });
    }

    await syncThemeRimColor();
    modelLoaded = true;
    await syncSetupCardUI();
    await petEl.setStyle("display", cfg.enabled && retreatStage !== "hide" ? "block" : "none");
    await syncEdgeTabUI();
    stepFrame(1 / 60);
    await pushFrameNow();
    wakeLoop(1200);
    if (uiBuilt) syncSettingsUI();
    return true;
  }

  glCanvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    glContextLost = true;
  });
  glCanvas.addEventListener("webglcontextrestored", () => {
    glContextLost = false;
    if (!document.hidden && !unloaded) recoverLostWebGL();
  });

  async function recoverLostWebGL() {
    if (unloaded || glRecovering) return;
    glRecovering = true;
    try {
      engine._initProgram();
      engine.vfx._initGL();
      await loadCharacter(currentCharId);
    } catch (err) {
      console.error("[agent_companion_live2d_lite] WebGL recovery failed:", err);
    } finally {
      glRecovering = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Retreat / Edge Peek / Edge Hide + Auto-Hide After Reply
  // ---------------------------------------------------------------------------
  let autoHideTimer = null;

  function clearAutoHideTimer() {
    if (autoHideTimer) {
      clearTimeout(autoHideTimer);
      autoHideTimer = null;
    }
  }

  function syncEdgeTabDot() {
    const t = getTheme();
    const st = rig?.stateName || "idle";
    edgeTabDotEl.setStyle("background", t.status[st] || t.status.idle).catch?.(() => {});
  }

  async function syncEdgeTabUI() {
    if (unloaded) return;
    const showTab = Boolean(cfg.enabled && retreatStage === "hide");
    try {
      if (!showTab) {
        await edgeTabEl.setStyle("display", "none");
        return;
      }
      const isLeft = retreatEdge === "left";
      const topY = Math.max(60, Math.min(viewportH - 80, Math.round(pos.y + getPetDims().h * 0.45)));
      await Promise.all([
        edgeTabEl.setStyle("display", "flex"),
        edgeTabEl.setStyle("top", `${topY}px`),
        edgeTabEl.setStyle("bottom", "auto"),
        edgeTabEl.setStyle("left", isLeft ? "0" : "auto"),
        edgeTabEl.setStyle("right", isLeft ? "auto" : "0"),
        edgeTabEl.setStyle("borderRadius", isLeft ? "0 10px 10px 0" : "10px 0 0 10px"),
        edgeTabIconEl.setInnerHTML(isLeft ? SVG.chevRight : SVG.chevLeft),
      ]);
      syncEdgeTabDot();
    } catch (_) {}
  }

  function setCornerGripsVisible(show) {
    const disp = show ? "flex" : "none";
    const pe = show ? "auto" : "none";
    moveGripL.setStyle("display", disp).catch?.(() => {});
    moveGripL.setStyle("pointerEvents", pe).catch?.(() => {});
    moveGripR.setStyle("display", disp).catch?.(() => {});
    moveGripR.setStyle("pointerEvents", pe).catch?.(() => {});
    if (show) {
      moveGripL.setStyle("opacity", "0.52").catch?.(() => {});
      moveGripR.setStyle("opacity", "0.52").catch?.(() => {});
    }
  }

  function cancelRestoreGlide() {
    if (restoreGlideTimer) {
      clearTimeout(restoreGlideTimer);
      restoreGlideTimer = null;
    }
    if (restoreGlideActive) {
      restoreGlideActive = false;
      petEl.setStyle("transition", "none").catch?.(() => {});
    }
  }

  async function enterRetreat(style = cfg.retreatStyle, edge = null, opts = {}) {
    if (!modelLoaded || !rig) return;
    clearAutoHideTimer();
    cancelRestoreGlide();
    const { w } = getPetDims();
    const chosenEdge = edge === "left" || edge === "right"
      ? edge
      : pos.x + w * 0.5 < viewportW * 0.5
        ? "left"
        : "right";
    if (opts.restorePos && typeof opts.restorePos.x === "number" && typeof opts.restorePos.y === "number") {
      savedVisiblePos = clampPosition(opts.restorePos.x, opts.restorePos.y);
      cfg.posX = savedVisiblePos.x;
      cfg.posY = savedVisiblePos.y;
      saveSettingsSoon();
    } else if (retreatStage === "visible") {
      savedVisiblePos = clampPosition(pos.x, pos.y);
    }
    retreatEdge = chosenEdge;
    retreatStage = style === "hide" ? "hide" : "peek";

    setCornerGripsVisible(false);

    const dockX = chosenEdge === "left" ? 0 : Math.max(0, viewportW - w);
    pos = { x: dockX, y: Math.max(-Math.round(getPetDims().h * 0.1), Math.min(viewportH - Math.round(getPetDims().h * 0.8), pos.y)) };
    lastTx = NaN;
    cachedPetRect = null;

    rig.wakeFromSleep({ startle: false, playSfx: false });
    if (retreatStage === "peek") {
      await petEl.setStyle("display", cfg.enabled ? "block" : "none");
      await syncEdgeTabUI();
      rig.setRetreatPeek(true, chosenEdge);
      engine.setRetreatPose("peek", chosenEdge, { immediate: Boolean(opts.immediate) });
      peekBtn.setInnerHTML(SVG.restore).catch?.(() => {});
      wakeLoop(900);
    } else {
      rig.setRetreatPeek(false, chosenEdge);
      engine.setRetreatPose("hide", chosenEdge, { immediate: Boolean(opts.immediate) });
      peekBtn.setInnerHTML(SVG.restore).catch?.(() => {});
      if (opts.immediate) {
        await petEl.setStyle("display", "none");
        await syncEdgeTabUI();
      } else {
        wakeLoop(950);
        setTimeout(() => {
          if (!unloaded && retreatStage === "hide") {
            petEl.setStyle("display", "none").catch?.(() => {});
            syncEdgeTabUI();
          }
        }, 650);
      }
    }
  }

  async function enterVisible(opts = {}) {
    if (!modelLoaded || !rig) return;
    clearAutoHideTimer();
    cancelRestoreGlide();
    const wasHidden = retreatStage === "hide";
    const wasRetreated = retreatStage !== "visible";
    retreatStage = "visible";

    const { w } = getPetDims();
    const targetPos = clampPosition(savedVisiblePos.x, savedVisiblePos.y);
    const useGlide = wasRetreated && !opts.immediate && opts.hop !== false;

    await syncEdgeTabUI();
    peekBtn.setInnerHTML(SVG.peek).catch?.(() => {});
    rig.setRetreatPeek(false, retreatEdge);
    engine.setRetreatPose("visible", retreatEdge, {
      immediate: Boolean(opts.immediate),
      hop: wasRetreated && opts.hop !== false,
    });

    if (useGlide) {
      // Native GPU-compositor 60-120fps slide from the REAL screen edge to savedVisiblePos!
      const dockX = retreatEdge === "left" ? 0 : Math.max(0, viewportW - w);
      const startY = Math.max(-Math.round(getPetDims().h * 0.1), Math.min(viewportH - Math.round(getPetDims().h * 0.8), pos.y));
      setCornerGripsVisible(false);
      await petEl.setStyle("transition", "none");
      await petEl.setStyle("transform", `translate3d(${Math.round(dockX)}px, ${Math.round(startY)}px, 0)`);
      if (cfg.enabled) await petEl.setStyle("display", "block");

      // Paint first hop-out frame immediately before starting compositor slide
      stepFrame(1 / 60);
      lastTx = Math.round(targetPos.x);
      lastTy = Math.round(targetPos.y);
      pos = { ...targetPos };
      cachedPetRect = null;
      await pushFrameNow();

      // Force main-DOM layout flush, then trigger GPU-composited CSS glide to targetPos
      await petEl.getBoundingClientRect().catch?.(() => {});
      restoreGlideActive = true;
      await petEl.setStyle("transition", "transform 340ms cubic-bezier(0.22, 1, 0.36, 1)");
      await petEl.setStyle("transform", `translate3d(${lastTx}px, ${lastTy}px, 0)`);
      restoreGlideTimer = setTimeout(() => {
        restoreGlideTimer = null;
        restoreGlideActive = false;
        petEl.setStyle("transition", "none").catch?.(() => {});
        cachedPetRect = null;
        if (!unloaded && retreatStage === "visible") setCornerGripsVisible(true);
      }, 360);
    } else {
      pos = targetPos;
      lastTx = NaN;
      cachedPetRect = null;
      if (cfg.enabled) await petEl.setStyle("display", "block");
      setCornerGripsVisible(true);
      if (opts.immediate) {
        stepFrame(1 / 60);
        await pushFrameNow();
      }
    }

    if (wasHidden || wasRetreated) {
      wakeLoop(1350);
    }
  }

  function scheduleAutoHideAfterReply() {
    clearAutoHideTimer();
    if (!cfg.autoHideAfterReply || !cfg.enabled || unloaded) return;
    const delayMs = Math.max(1000, Math.round((Number(cfg.autoHideDelaySec) || 2.5) * 1000));
    autoHideTimer = setTimeout(() => {
      autoHideTimer = null;
      if (unloaded || !cfg.autoHideAfterReply || dragState || settingsOpen || speechActive) return;
      if (rig && (rig.stateName === "idle" || rig.stateName === "done")) {
        enterRetreat(cfg.retreatStyle);
      }
    }, delayMs);
  }

  // ---------------------------------------------------------------------------
  // 6. Speech Bubble, Size Badge & Bounded Pseudo-Viseme Lip-Sync (Max ~4.5s)
  // ---------------------------------------------------------------------------
  let bubbleTimer = null;
  let sizeBadgeTimer = null;
  let speechQueue = "";
  let speechIdx = 0;
  let speechCharAccum = 0;
  let speechActive = false;
  let doneReturnTimer = null;
  let workingEscalationTimer = null;
  let lastOutputHookAt = 0;

  async function showBadge(text, ms = 1200) {
    if (unloaded) return;
    if (sizeBadgeTimer) clearTimeout(sizeBadgeTimer);
    try {
      await sizeBadgeEl.setTextContent(String(text));
      await sizeBadgeEl.setStyle("opacity", "1");
      await sizeBadgeEl.setStyle("visibility", "visible");
      sizeBadgeTimer = setTimeout(async () => {
        sizeBadgeTimer = null;
        if (unloaded) return;
        try {
          await sizeBadgeEl.setStyle("opacity", "0");
          await sizeBadgeEl.setStyle("visibility", "hidden");
        } catch (_) {}
      }, ms);
    } catch (_) {}
  }

  function showSizeBadge(ms = 1200) {
    const { w, h } = getPetDims();
    return showBadge(`${Number(cfg.scale).toFixed(2)}× · ${w}×${h} (${renderW}×${renderH})`, ms);
  }

  async function showBubble(text, ms = 2500, stateKey = null) {
    if (unloaded || !cfg.bubbles || !cfg.enabled || retreatStage === "hide" || !text || !String(text).trim()) return;
    if (bubbleTimer) clearTimeout(bubbleTimer);
    try {
      const t = getTheme();
      const { w } = getPetDims();
      if (pos.y < 52) {
        await bubbleEl.setStyle("bottom", "auto");
        await bubbleEl.setStyle("top", "98%");
      } else {
        await bubbleEl.setStyle("top", "auto");
        await bubbleEl.setStyle("bottom", "97%");
      }
      if (pos.x < 70) {
        await bubbleEl.setStyle("left", "8px");
        await bubbleEl.setStyle("right", "auto");
        await bubbleEl.setStyle("transform", "none");
      } else if (pos.x > viewportW - w - 70) {
        await bubbleEl.setStyle("left", "auto");
        await bubbleEl.setStyle("right", "8px");
        await bubbleEl.setStyle("transform", "none");
      } else {
        await bubbleEl.setStyle("left", "50%");
        await bubbleEl.setStyle("right", "auto");
        await bubbleEl.setStyle("transform", "translateX(-50%)");
      }
      const dotColor = stateKey && t.status[stateKey] ? t.status[stateKey] : null;
      if (dotColor) {
        await bubbleDotEl.setStyle("display", "inline-block");
        await bubbleDotEl.setStyle("background", dotColor);
      } else {
        await bubbleDotEl.setStyle("display", "none");
      }
      await bubbleTextEl.setTextContent(String(text));
      await bubbleEl.setStyle("opacity", "1");
      await bubbleEl.setStyle("visibility", "visible");
      bubbleTimer = setTimeout(async () => {
        bubbleTimer = null;
        if (unloaded) return;
        try {
          await bubbleEl.setStyle("opacity", "0");
          await bubbleEl.setStyle("visibility", "hidden");
        } catch (_) {}
      }, ms);
    } catch (_) {}
  }

  function cleanTextForLipSync(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw
      .replace(/\x3cstyle[\s\S]*?\x3c\/style>/gi, " ")
      .replace(/\x3cscript[\s\S]*?\x3c\/script>/gi, " ")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/[*_`~#>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function finishReplySequence() {
    if (doneReturnTimer) clearTimeout(doneReturnTimer);
    doneReturnTimer = setTimeout(() => {
      doneReturnTimer = null;
      if (!unloaded && rig && rig.stateName === "responding") {
        rig.setState("done");
        syncEdgeTabDot();
        wakeLoop(2100);
        if (uiBuilt) syncSettingsUI();
        doneReturnTimer = setTimeout(() => {
          doneReturnTimer = null;
          if (!unloaded && rig && rig.stateName === "done") {
            rig.setState("idle");
            syncEdgeTabDot();
            wakeLoop(700);
            if (uiBuilt) syncSettingsUI();
            scheduleAutoHideAfterReply();
          }
        }, 1900);
      }
    }, 320);
  }

  async function startLipSyncFromText(rawText) {
    if (!rig || !modelLoaded) return;
    stopLoadingSpinnerWatch();
    clearAutoHideTimer();
    if (workingEscalationTimer) {
      clearTimeout(workingEscalationTimer);
      workingEscalationTimer = null;
    }
    if (doneReturnTimer) {
      clearTimeout(doneReturnTimer);
      doneReturnTimer = null;
    }

    // Pop out smoothly if hidden/peeked when response arrives!
    if (retreatStage !== "visible") {
      await enterVisible({ hop: true });
    }

    const snippet = cleanTextForLipSync(rawText).slice(0, 110);
    rig.setState("responding");
    syncEdgeTabDot();
    if (uiBuilt) syncSettingsUI();

    if (cfg.lipSync && snippet.length > 0) {
      speechQueue = snippet;
      speechIdx = 0;
      speechCharAccum = 0;
      speechActive = true;
      wakeLoop(5000);
    } else {
      speechActive = false;
      speechQueue = "";
      wakeLoop(1600);
      doneReturnTimer = setTimeout(() => {
        doneReturnTimer = null;
        finishReplySequence();
      }, 1100);
    }
  }

  function stepLipSync(dt) {
    if (!speechActive || !rig) return;
    speechCharAccum += dt * 24;
    while (speechCharAccum >= 1 && speechIdx < speechQueue.length) {
      speechCharAccum -= 1;
      rig.pushSpeechTextChar(speechQueue[speechIdx++]);
    }
    if (speechIdx >= speechQueue.length) {
      speechActive = false;
      speechQueue = "";
      finishReplySequence();
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Freeze-Proof 60fps Active + 30fps Intermittent Idle Burst / 0Hz Engine
  // ---------------------------------------------------------------------------
  const perf = {
    fps: 0,
    renderMs: 0,
    encodeMs: 0,
    sendMs: 0,
    frameKb: 0,
    modeLabel: "0 Hz 절전",
    framesInSec: 0,
    secStart: performance.now(),
  };

  // Single-hop macrotask yielder (ONLY 1 message per actually rendered frame; NEVER spins!)
  let yieldChan = null;
  let yieldResolve = null;
  try {
    yieldChan = new MessageChannel();
    yieldChan.port1.onmessage = () => {
      const fn = yieldResolve;
      yieldResolve = null;
      if (fn) fn();
    };
  } catch (_) {
    yieldChan = null;
  }

  function yieldOneMacrotask() {
    if (!yieldChan) return new Promise((r) => setTimeout(r, 4));
    return new Promise((resolve) => {
      yieldResolve = resolve;
      yieldChan.port2.postMessage(0);
    });
  }

  let wakeResolve = null;
  let activityUntil = performance.now() + 1400;
  // Zero-teleport continuous idle motion state (NEVER mutates rig.time / phases / spring positions!)
  // phase: "easeIn" -> "play" -> "easeOut"
  let activeIdleBurst = null; // { kind: "blink"|"breath_lift"|"tail_sway", phase, startedAt, phaseAt, dir, impulse1, impulse2, animSpeed }
  let idleSettleState = null; // { phase: "wait"|"easeOut", startedAt, easeOutAt, animSpeed }
  let lastIdleBodyKind = "";
  let idleBurstTimer = null;
  let lastTickMs = performance.now();
  let lastVpSyncAt = performance.now();
  let frameInFlight = false;
  let timerClampedDetected = false;
  let clampHits = 0;

  function clearIdleBurstTimer() {
    if (idleBurstTimer) {
      clearTimeout(idleBurstTimer);
      idleBurstTimer = null;
    }
  }

  function getRestLidValue() {
    if (!rig) return 0;
    return (rig.idleEyelidBase || 0) + (rig.sleepyFactor || 0) * 0.42;
  }

  function isBlinkFullyOpen() {
    if (!rig) return true;
    const restLid = getRestLidValue();
    return rig.blinkPhase < 0 && !rig.pendingDoubleBlink && Math.abs((rig.blinkValue || 0) - restLid) < 0.012;
  }

  function areIdleSpringsSettled(posTol = 0.014, velTol = 0.036) {
    if (!rig || !rig.springs) return true;
    const sp = rig.springs;
    const keys = [
      "headX", "headY", "headTilt",
      "tailSeg0", "tailSeg1", "tailSeg2",
      "wingL", "wingR", "dorsalFin",
      "armL", "armR", "chestPuff",
    ];
    for (let i = 0; i < keys.length; i++) {
      const s = sp[keys[i]];
      if (!s) continue;
      if (Math.abs(s.x) > posTol || Math.abs(s.v) > velTol) return false;
    }
    return true;
  }

  function startIdleBurst(kind) {
    if (!rig) return;
    const now = performance.now();
    const dir = Math.random() < 0.5 ? 1 : -1;
    idleSettleState = null;
    rig.blinkTimer = 99; // Suppress random autonomous blinks so eyes never freeze half-closed!

    if (kind === "blink") {
      rig.triggerBlink();
      activeIdleBurst = {
        kind: "blink",
        phase: "play",
        startedAt: now,
        phaseAt: now,
        dir,
        impulse1: true,
        impulse2: true,
        animSpeed: 1.0,
      };
    } else if (kind === "breath_lift") {
      lastIdleBodyKind = "breath_lift";
      activeIdleBurst = {
        kind: "breath_lift",
        phase: "easeIn",
        startedAt: now,
        phaseAt: now,
        dir,
        impulse1: false,
        impulse2: true,
        animSpeed: 0.0,
      };
    } else {
      lastIdleBodyKind = "tail_sway";
      activeIdleBurst = {
        kind: "tail_sway",
        phase: "easeIn",
        startedAt: now,
        phaseAt: now,
        dir,
        impulse1: false,
        impulse2: false,
        animSpeed: 0.0,
      };
    }
  }

  function updateIdleBurstLifecycle(now) {
    if (!activeIdleBurst || !rig) return false;
    const b = activeIdleBurst;
    const elapsed = now - b.startedAt;
    rig.blinkTimer = 99;

    if (b.kind === "blink") {
      if (b.phase === "play") {
        b.animSpeed = 1.0;
        if ((elapsed >= 240 && isBlinkFullyOpen()) || elapsed >= 1600) {
          b.phase = "easeOut";
          b.phaseAt = now;
        }
        return true;
      }
      const u = Math.min(1, (now - b.phaseAt) / 220);
      b.animSpeed = 0.5 * (1 + Math.cos(Math.PI * u));
      if (u >= 1) {
        activeIdleBurst = null;
        return false;
      }
      return true;
    }

    // Body loop animations: smooth cosine ease-in (0->1) -> natural damped oscillation -> smooth cosine ease-out (1->0)
    // ZERO direct position/phase overwrites so parts NEVER jump or teleport!
    if (b.phase === "easeIn") {
      const u = Math.min(1, (now - b.phaseAt) / 240);
      b.animSpeed = 0.5 * (1 - Math.cos(Math.PI * u));
      if (!b.impulse1 && elapsed >= 90) {
        b.impulse1 = true;
        if (b.kind === "breath_lift") {
          rig.springs?.chestPuff?.impulse(0.78);
          rig.springs?.headY?.impulse(-0.13);
          rig.springs?.armL?.impulse(0.08);
          rig.springs?.armR?.impulse(-0.08);
          if (rig._hasWings) {
            rig.springs?.wingL?.impulse(-0.15);
            rig.springs?.wingR?.impulse(-0.15);
          }
          if (rig._hasDorsalFin) rig.springs?.dorsalFin?.impulse(0.18);
          rig._impulseTail?.(b.dir * 0.16);
        } else {
          rig._impulseTail?.(b.dir * 0.34);
          rig.springs?.headTilt?.impulse(b.dir * 0.12);
          rig.springs?.headX?.impulse(b.dir * 0.14);
          if (rig._hasWings) {
            rig.springs?.wingL?.impulse(b.dir * 0.11);
            rig.springs?.wingR?.impulse(-b.dir * 0.11);
          }
          if (rig._hasDorsalFin) rig.springs?.dorsalFin?.impulse(b.dir * 0.18);
        }
      }
      if (u >= 1) {
        b.phase = "play";
        b.phaseAt = now;
        b.animSpeed = 1.0;
      }
      return true;
    }

    if (b.phase === "play") {
      b.animSpeed = 1.0;
      if (b.kind === "tail_sway" && !b.impulse2 && elapsed >= 560) {
        b.impulse2 = true;
        rig._impulseTail?.(-b.dir * 0.20);
        rig.springs?.headTilt?.impulse(-b.dir * 0.07);
        if (rig._hasWings) {
          rig.springs?.wingL?.impulse(-b.dir * 0.06);
          rig.springs?.wingR?.impulse(b.dir * 0.06);
        }
      }
      const minPlay = b.kind === "breath_lift" ? 1350 : 1550;
      const maxPlay = b.kind === "breath_lift" ? 3300 : 3600;
      if (elapsed >= minPlay && isBlinkFullyOpen() && (areIdleSpringsSettled(0.012, 0.032) || elapsed >= maxPlay)) {
        b.phase = "easeOut";
        b.phaseAt = now;
      }
      return true;
    }

    // Smooth 620ms cosine ease-out deceleration (1.0 -> 0.0) straight into 0 Hz!
    const u = Math.min(1, (now - b.phaseAt) / 620);
    b.animSpeed = 0.5 * (1 + Math.cos(Math.PI * u));
    if (u >= 1) {
      activeIdleBurst = null;
      return false;
    }
    return true;
  }

  // Smooth zero-teleport wind-down after ANY active motion (touch, hop-in, reply done) before 0 Hz!
  function beginIdleSettle(now) {
    if (!rig || (rig.stateName !== "idle" && rig.stateName !== "drowsy")) return false;
    if (idleSettleState) return true;
    rig.blinkTimer = 99;
    idleSettleState = {
      phase: "wait",
      startedAt: now,
      easeOutAt: 0,
      animSpeed: 1.0,
    };
    return true;
  }

  function updateIdleSettleLifecycle(now) {
    if (!idleSettleState || !rig) return false;
    const st = idleSettleState;
    rig.blinkTimer = 99;

    if (st.phase === "wait") {
      st.animSpeed = 1.0;
      const elapsed = now - st.startedAt;
      // Wait for eyes to be 100% open + active springs to naturally settle before decelerating to 0 Hz!
      if (isBlinkFullyOpen() && (areIdleSpringsSettled(0.016, 0.045) || elapsed >= 1350)) {
        st.phase = "easeOut";
        st.easeOutAt = now;
      } else if (elapsed >= 2200 && isBlinkFullyOpen()) {
        st.phase = "easeOut";
        st.easeOutAt = now;
      }
      return true;
    }

    const u = Math.min(1, (now - st.easeOutAt) / 620);
    st.animSpeed = 0.5 * (1 + Math.cos(Math.PI * u));
    if (u >= 1) {
      idleSettleState = null;
      return false;
    }
    return true;
  }

  function scheduleNextIdleBurst() {
    clearIdleBurstTimer();
    if (unloaded || cfg.idleMode !== "burst" || !cfg.enabled || retreatStage === "hide" || settingsOpen) return;
    const waitMs = Math.round(3600 + Math.random() * 4000);
    idleBurstTimer = setTimeout(() => {
      idleBurstTimer = null;
      if (unloaded || document.hidden || !cfg.enabled || !modelLoaded || !rig || settingsOpen || retreatStage === "hide") {
        return;
      }
      if (rig.stateName !== "idle" && rig.stateName !== "drowsy") return;
      const roll = Math.random();
      if (roll < 0.44) {
        startIdleBurst("blink");
      } else {
        const nextBody =
          lastIdleBodyKind === "breath_lift"
            ? "tail_sway"
            : lastIdleBodyKind === "tail_sway"
              ? "breath_lift"
              : roll < 0.72
                ? "breath_lift"
                : "tail_sway";
        startIdleBurst(nextBody);
      }
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      }
    }, waitMs);
  }

  function wakeLoop(activeMs = 1400) {
    clearIdleBurstTimer();
    activeIdleBurst = null;
    idleSettleState = null;
    const until = performance.now() + activeMs;
    if (until > activityUntil) activityUntil = until;
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  }

  function waitForWake() {
    perf.fps = 0;
    perf.modeLabel = settingsOpen ? "일시정지" : "절전";
    updatePerfHud();
    if (!settingsOpen && cfg.enabled && retreatStage !== "hide" && cfg.idleMode === "burst") {
      scheduleNextIdleBurst();
    }
    return new Promise((resolve) => {
      wakeResolve = () => {
        clearIdleBurstTimer();
        lastTickMs = performance.now();
        resolve();
      };
    });
  }

  function sleepZeroCpu(ms) {
    const want = Math.max(1, Math.round(ms));
    const t0 = performance.now();
    return new Promise((resolve) => {
      setTimeout(() => {
        const actual = performance.now() - t0;
        if (!document.hidden && actual > want + 180) {
          clampHits++;
          if (clampHits >= 2) timerClampedDetected = true;
        } else {
          clampHits = 0;
          if (actual < want + 60) timerClampedDetected = false;
        }
        resolve();
      }, want);
    });
  }

  // Real-time 1.00x sub-stepping + smooth animSpeed scaling (0..1) so idle ease-in/out NEVER teleports!
  function stepFrame(wallDt, animSpeed = 1.0) {
    if (!modelLoaded || !rig) return;
    if (glContextLost || engine.gl?.isContextLost?.()) {
      glContextLost = true;
      if (!document.hidden) recoverLostWebGL();
      return;
    }
    const t0 = performance.now();
    const total = Math.max(0.001, Math.min(0.36, wallDt));
    const spScale = Math.max(0, Math.min(1, Number(animSpeed)));
    const maxChunk = 0.04;
    const steps = total > maxChunk ? Math.min(9, Math.ceil(total / maxChunk)) : 1;
    const sub = total / steps;

    for (let i = 0; i < steps; i++) {
      stepLipSync(sub);
      if (!cfg.autoSleep && (rig.stateName === "idle" || rig.stateName === "drowsy")) {
        rig.idleElapsed = 0;
      }
      rig.update(sub * spScale, sub);
    }
    engine.render(total * (spScale > 0.001 ? 1 : 0.001));
    perf.renderMs = +(performance.now() - t0).toFixed(1);
  }

  // Timeout-guarded Promise helper so another fullscreen plugin overlay can NEVER deadlock our IPC!
  function withTimeout(promise, ms = 500) {
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (!done) { done = true; resolve(false); }
      }, ms);
      promise.then(
        () => { if (!done) { done = true; clearTimeout(t); resolve(true); } },
        () => { if (!done) { done = true; clearTimeout(t); resolve(false); } }
      );
    });
  }

  async function pushFrameNow() {
    if (unloaded || !modelLoaded || !cfg.enabled || frameInFlight) return false;
    frameInFlight = true;
    try {
      const te0 = performance.now();
      const usePng = Boolean(cfg.losslessFrame) || !SUPPORTS_WEBP_ENCODE;
      const dataUrl = usePng
        ? glCanvas.toDataURL("image/png")
        : glCanvas.toDataURL("image/webp", FIXED_WEBP_QUALITY);
      if (!dataUrl || dataUrl.length < 64 || unloaded) return false;
      perf.encodeMs = +(performance.now() - te0).toFixed(1);
      perf.frameKb = +((dataUrl.length * 0.75) / 1024).toFixed(1);

      const ts0 = performance.now();
      await withTimeout(syncPetBoxSize(), 400);
      const tx = Math.round(pos.x);
      const ty = Math.round(pos.y);
      const tasks = [];
      if (tx !== lastTx || ty !== lastTy) {
        lastTx = tx;
        lastTy = ty;
        cachedPetRect = null;
        tasks.push(petEl.setStyle("transform", `translate3d(${tx}px, ${ty}px, 0)`));
      }
      if (effectiveTransfer === "bg") {
        tasks.push(frameEl.setStyle("backgroundImage", `url("${dataUrl}")`));
      } else {
        tasks.push(
          frameEl.setInnerHTML(
            `<img src="${dataUrl}" style="width:100%;height:100%;object-fit:contain;object-position:center bottom;display:block;pointer-events:none">`
          )
        );
      }
      const ok = await withTimeout(Promise.all(tasks), 500);
      if (!ok) return false;

      const ts1 = performance.now();
      perf.sendMs = +(ts1 - ts0).toFixed(1);
      perf.framesInSec++;
      if (ts1 - perf.secStart >= 1000) {
        perf.fps = Math.round((perf.framesInSec * 1000) / (ts1 - perf.secStart));
        perf.framesInSec = 0;
        perf.secStart = ts1;
        updatePerfHud();
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      frameInFlight = false;
    }
  }

  // Single-frame render helper when user tweaks a visual option inside paused Settings modal
  async function renderOnePreviewFrame() {
    if (unloaded || !modelLoaded || !cfg.enabled || retreatStage === "hide") return;
    stepFrame(1 / 60);
    await pushFrameNow();
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && modelLoaded && !unloaded) {
      lastTickMs = performance.now();
      const lost = glContextLost || Boolean(engine.gl?.isContextLost?.());
      if (lost) recoverLostWebGL();
      else if (retreatStage !== "hide" && !settingsOpen) {
        lastTx = NaN;
        wakeLoop(600);
      }
    }
  });

  function isActiveMotion(now) {
    return (
      now < activityUntil ||
      speechActive ||
      Boolean(dragState) ||
      restoreGlideActive ||
      engine.isRetreatAnimating() ||
      Boolean(
        rig &&
          (rig.isHighMotion() ||
            rig.stateName === "thinking" ||
            rig.stateName === "working" ||
            rig.stateName === "responding" ||
            rig.stateName === "error" ||
            rig.stateName === "done")
      )
    );
  }

  let wasRunningBeforeSleep = true;

  async function mainLoop() {
    while (!unloaded) {
      const hidden = typeof document !== "undefined" && document.hidden;
      if (hidden || !cfg.enabled || !modelLoaded || settingsOpen || (retreatStage === "hide" && !engine.isRetreatAnimating())) {
        await waitForWake();
        continue;
      }

      const now = performance.now();
      if (now - lastVpSyncAt > 4000) {
        lastVpSyncAt = now;
        refreshViewport().then(() => {
          if (retreatStage === "visible" && !restoreGlideActive && !dragState) pos = clampPosition(pos.x, pos.y);
        });
      }

      const active = isActiveMotion(now);
      let inIdleBurst = !active && updateIdleBurstLifecycle(now);
      let inIdleSettle = false;

      if (!active && !inIdleBurst && (cfg.idleMode !== "always" || Number(cfg.idleFps) <= 0)) {
        if (wasRunningBeforeSleep || !isBlinkFullyOpen() || idleSettleState) {
          if (!idleSettleState) beginIdleSettle(now);
          inIdleSettle = updateIdleSettleLifecycle(now);
          if (!inIdleSettle) {
            wasRunningBeforeSleep = false;
            await waitForWake();
            continue;
          }
        } else {
          await waitForWake();
          continue;
        }
      } else {
        wasRunningBeforeSleep = true;
      }

      const isThinkingSteady =
        rig &&
        (rig.stateName === "thinking" || rig.stateName === "working") &&
        !dragState &&
        !speechActive &&
        !restoreGlideActive &&
        !engine.isRetreatAnimating() &&
        now >= activityUntil;

      const targetFps = active
        ? isThinkingSteady
          ? 24
          : Math.max(24, Math.min(60, Number(cfg.activeFps) || 60))
        : inIdleBurst || inIdleSettle
          ? 30
          : Math.max(4, Math.min(60, Number(cfg.idleFps) || 30));

      const animSpeed = active
        ? 1.0
        : inIdleBurst
          ? activeIdleBurst?.animSpeed ?? 1.0
          : inIdleSettle
            ? idleSettleState?.animSpeed ?? 1.0
            : 1.0;

      perf.modeLabel = active ? `${targetFps}fps` : inIdleBurst ? "30fps" : inIdleSettle ? "감속" : `${targetFps}fps`;

      const interval = 1000 / targetFps;
      const wallDt = Math.max(0.004, (now - lastTickMs) / 1000);
      lastTickMs = now;

      stepFrame(wallDt, animSpeed);
      const pushed = await pushFrameNow();

      const spent = performance.now() - now;
      const remaining = interval - spent;

      // High-FPS active pacing without Windows/Android 15.6ms setTimeout quantization to 30fps!
      if (!pushed) {
        await sleepZeroCpu(50);
      } else if (active && targetFps >= 45 && remaining <= 7.5) {
        await yieldOneMacrotask();
      } else if ((active || inIdleBurst || inIdleSettle) && (remaining <= 2.5 || (timerClampedDetected && !isThinkingSteady))) {
        await yieldOneMacrotask();
      } else {
        const waitMs = targetFps >= 45 ? Math.max(1, Math.floor(remaining - 4)) : Math.max(4, Math.round(remaining));
        await sleepZeroCpu(waitMs);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Pointer Interactions (Bottom Move Grips · Drag-to-Edge · Poke/Pet/Rub)
  // ---------------------------------------------------------------------------
  let dragState = null;
  let wheelSaveTimer = null;
  let chromeShown = false;
  let toolbarClickGuardUntil = 0;
  let lastGazeAt = 0;
  const listenerIds = [];

  function setSecondaryChromeVisible(show) {
    const want = Boolean(
      show &&
        !isMobileEnv() &&
        modelLoaded &&
        !settingsOpen &&
        (!dragState || dragState.mode !== "move")
    );
    gearBtn.setStyle("opacity", want || show ? "0.98" : "0.72").catch?.(() => {});
    if (want === chromeShown) return;
    chromeShown = want;
    toolbarEl.setStyle("opacity", want ? "0.96" : "0").catch?.(() => {});
    toolbarEl.setStyle("pointerEvents", want ? "auto" : "none").catch?.(() => {});
  }

  async function applyScale(nextScale, opts = {}) {
    const clamped = Math.round(Math.max(0.55, Math.min(1.6, Number(nextScale) || 1.05)) * 100) / 100;
    if (Math.abs(clamped - cfg.scale) < 0.004 && !opts.force) return;
    const oldDims = getPetDims();
    cfg.scale = clamped;
    const newDims = getPetDims();
    pos = clampPosition(pos.x + (oldDims.w - newDims.w) * 0.5, pos.y + (oldDims.h - newDims.h));
    if (retreatStage === "visible") savedVisiblePos = { ...pos };
    cfg.posX = pos.x;
    cfg.posY = pos.y;
    applyCanvasResolution();
    await syncPetBoxSize();
    if (opts.showBadge !== false) showSizeBadge(1200);
    if (uiBuilt) syncSettingsUI();
    if (settingsOpen) await renderOnePreviewFrame();
    else wakeLoop(800);

    if (opts.persist !== false) {
      clearTimeout(wheelSaveTimer);
      wheelSaveTimer = setTimeout(() => saveSettings(), 260);
    }
  }

  function stepSizePreset(delta) {
    const curStep = findNearestSizeStep(cfg.scale);
    const idx = SIZE_STEPS.indexOf(curStep);
    const nextIdx = Math.max(0, Math.min(SIZE_STEPS.length - 1, idx + delta));
    return applyScale(SIZE_STEPS[nextIdx].scale, { showBadge: true });
  }

  async function safeListen(el, type, fn) {
    if (!el || typeof el.addEventListener !== "function") return false;
    try {
      const id = await el.addEventListener(type, fn);
      if (id != null) listenerIds.push({ el, type, id });
      return true;
    } catch (_) {
      return false;
    }
  }

  // Trigger edge hide only once ~37% of box crosses border (half of one chest, just before cheek hits edge)
  function detectEdgeSnap(boxX) {
    const { w } = getPetDims();
    if (boxX <= -w * 0.37) return "left";
    if (boxX + w >= viewportW + w * 0.37) return "right";
    return null;
  }

  async function startMoveDrag(ev) {
    if (unloaded || !cfg.enabled || !modelLoaded) return;
    toolbarClickGuardUntil = performance.now() + 350;
    clearAutoHideTimer();
    sfx.unlock();
    if (retreatStage !== "visible") {
      await enterVisible({ immediate: true });
    }
    const cx = typeof ev?.clientX === "number" ? ev.clientX : pos.x + 80;
    const cy = typeof ev?.clientY === "number" ? ev.clientY : pos.y + 80;
    dragState = {
      mode: "move",
      startClientX: cx,
      startClientY: cy,
      lastClientX: cx,
      lastClientY: cy,
      startPosX: pos.x,
      startPosY: pos.y,
      downHit: null,
      edgeSnap: null,
      petRect: await getPetRectCached(true),
    };
    setSecondaryChromeVisible(false);
    petEl.setStyle("cursor", "grabbing").catch?.(() => {});
    moveGripL.setStyle("opacity", "0.96").catch?.(() => {});
    moveGripR.setStyle("opacity", "0.96").catch?.(() => {});
  }

  await safeListen(petEl, "pointerenter", () => setSecondaryChromeVisible(true));
  await safeListen(petEl, "pointerleave", () => setSecondaryChromeVisible(false));

  // Edge restore tab: 1 tap pops companion right back out!
  await safeListen(edgeTabEl, "click", async () => {
    sfx.unlock();
    await enterVisible({ hop: true });
  });

  // Setup card: 1 tap opens Settings directly on Character & View to download character packs
  await safeListen(setupCardEl, "click", async () => {
    if (unloaded || settingsOpen) return;
    await openSettingsPanel("appearance");
  });

  // Settings gear: trigger on CLICK ONLY (never pointerdown -> eliminates mobile double-tap/ghost-click!)
  await safeListen(gearBtn, "pointerdown", () => {
    toolbarClickGuardUntil = performance.now() + 450;
    dragState = null;
  });
  await safeListen(gearBtn, "click", async () => {
    if (unloaded || settingsOpen) return;
    toolbarClickGuardUntil = performance.now() + 450;
    dragState = null;
    setSecondaryChromeVisible(false);
    await openSettingsPanel();
  });

  await safeListen(shrinkBtn, "click", async () => {
    if (unloaded) return;
    toolbarClickGuardUntil = performance.now() + 350;
    await stepSizePreset(-1);
  });

  await safeListen(growBtn, "click", async () => {
    if (unloaded) return;
    toolbarClickGuardUntil = performance.now() + 350;
    await stepSizePreset(+1);
  });

  await safeListen(peekBtn, "click", async () => {
    if (unloaded) return;
    toolbarClickGuardUntil = performance.now() + 350;
    if (retreatStage === "visible") await enterRetreat(cfg.retreatStyle);
    else await enterVisible({ hop: true });
  });

  await safeListen(moveGripL, "pointerdown", startMoveDrag);
  await safeListen(moveGripR, "pointerdown", startMoveDrag);

  async function clientToLocalCanvas(clientX, clientY, rect) {
    const r = rect || (await getPetRectCached());
    return {
      lx: ((clientX - r.left) / Math.max(1, r.width)) * renderW,
      ly: ((clientY - r.top) / Math.max(1, r.height)) * renderH,
    };
  }

  await safeListen(petEl, "pointerdown", async (ev) => {
    if (unloaded || !cfg.enabled || !modelLoaded || !rig) return;
    if (performance.now() < toolbarClickGuardUntil) return;
    clearAutoHideTimer();
    sfx.unlock();

    if (ev && ev.button === 2) return;
    if (ev && ev.button === 1) {
      setSecondaryChromeVisible(false);
      await openSettingsPanel();
      return;
    }

    const rect = await getPetRectCached(true);
    const cx = typeof ev?.clientX === "number" ? ev.clientX : rect.left + rect.width * 0.5;
    const cy = typeof ev?.clientY === "number" ? ev.clientY : rect.top + rect.height * 0.5;
    const { lx, ly } = await clientToLocalCanvas(cx, cy, rect);
    const hit = engine.hitTestPoint(lx, ly);

    // In partial-hide (peek) state: tapping the character hops them back to their saved spot;
    // ignore empty-space touches so a clipped peek pose is never dragged around.
    if (retreatStage === "peek") {
      if (hit) await enterVisible({ hop: true });
      return;
    }

    const forceMove = Boolean(ev?.shiftKey) || !hit;
    dragState = {
      mode: forceMove ? "move" : "poke",
      startClientX: cx,
      startClientY: cy,
      lastClientX: cx,
      lastClientY: cy,
      startPosX: pos.x,
      startPosY: pos.y,
      downHit: hit,
      edgeSnap: null,
      petAccumDist: 0,
      petAccumDx: 0,
      petAccumDy: 0,
      petRect: rect,
    };

    if (forceMove) {
      petEl.setStyle("cursor", "grabbing").catch?.(() => {});
    }
    wakeLoop(1600);
  });

  async function onGlobalPointerMove(ev) {
    if (unloaded || !cfg.enabled || !modelLoaded || !rig) return;
    const cx = ev?.clientX;
    const cy = ev?.clientY;
    if (typeof cx !== "number" || typeof cy !== "number") return;

    if (dragState) {
      const ds = dragState;
      const dxPx = cx - ds.lastClientX;
      const dyPx = cy - ds.lastClientY;
      const totalMove = Math.hypot(cx - ds.startClientX, cy - ds.startClientY);

      if (ds.mode === "move") {
        pos = clampPosition(ds.startPosX + (cx - ds.startClientX), ds.startPosY + (cy - ds.startClientY), true);
        ds.lastClientX = cx;
        ds.lastClientY = cy;
        const tx = Math.round(pos.x);
        const ty = Math.round(pos.y);
        if (tx !== lastTx || ty !== lastTy) {
          lastTx = tx;
          lastTy = ty;
          cachedPetRect = null;
          petEl.setStyle("transform", `translate3d(${tx}px, ${ty}px, 0)`).catch?.(() => {});
        }
        ds.edgeSnap = detectEdgeSnap(pos.x);
        return;
      }

      wakeLoop(1400);
      if (ds.mode === "poke" && totalMove > 7) {
        if (ds.downHit) {
          ds.mode =
            ds.downHit.zone === "head" || ds.downHit.zone === "dorsal_fin" || ds.downHit.zone === "horns"
              ? "pet"
              : "rub";
        } else {
          ds.mode = "move";
          petEl.setStyle("cursor", "grabbing").catch?.(() => {});
          return;
        }
      }

      const { lx, ly } = await clientToLocalCanvas(cx, cy, ds.petRect);
      if (ds.mode === "pet") {
        ds.petAccumDist += Math.hypot(dxPx, dyPx);
        ds.petAccumDx += dxPx;
        ds.petAccumDy += dyPx;
        if (ds.petAccumDist > 12) {
          const liveHit = engine.hitTestPoint(lx, ly) || ds.downHit;
          if (liveHit && (liveHit.zone === "head" || liveHit.zone === "dorsal_fin" || liveHit.zone === "horns")) {
            rig.handlePet(liveHit, ds.petAccumDx, ds.petAccumDy);
          } else if (liveHit) {
            rig.handleRub(liveHit, ds.petAccumDx, ds.petAccumDy);
          }
          ds.petAccumDist = 0;
          ds.petAccumDx = 0;
          ds.petAccumDy = 0;
        }
      } else if (ds.mode === "rub") {
        if (Math.hypot(dxPx, dyPx) >= 2) {
          const liveHit = engine.hitTestPoint(lx, ly);
          if (liveHit) rig.handleRub(liveHit, dxPx, dyPx);
        }
      }

      ds.lastClientX = cx;
      ds.lastClientY = cy;
      return;
    }

    if (!cfg.gazeFollow || retreatStage !== "visible" || isMobileEnv() || settingsOpen) return;
    const now = performance.now();
    if (now - lastGazeAt < 50) return;
    lastGazeAt = now;

    const r = await getPetRectCached();
    const centerX = r.left + r.width * 0.5;
    const centerY = r.top + r.height * 0.34;
    const nx = (cx - centerX) / Math.max(120, r.width * 0.65);
    const ny = (cy - centerY) / Math.max(120, r.height * 0.65);
    const distNorm = Math.hypot(cx - centerX, cy - centerY) / 460;
    if (rig.setPointerNormalized(nx, ny, distNorm)) {
      wakeLoop(850);
    }
  }

  async function onGlobalPointerUp(ev) {
    if (!dragState || unloaded) return;
    const ds = dragState;
    dragState = null;

    petEl.setStyle("cursor", "pointer").catch?.(() => {});
    if (retreatStage === "visible") {
      moveGripL.setStyle("opacity", "0.52").catch?.(() => {});
      moveGripR.setStyle("opacity", "0.52").catch?.(() => {});
    }

    if (ds.mode === "move") {
      const snap = detectEdgeSnap(pos.x);
      if (snap) {
        // Save the pre-drag position so restoring from peek/hide returns to where the user had it!
        await enterRetreat(cfg.retreatStyle, snap, {
          restorePos: { x: ds.startPosX, y: ds.startPosY },
        });
        return;
      }
      // Re-clamp cleanly back inside resting screen bounds if released before edge-hide threshold
      pos = clampPosition(pos.x, pos.y, false);
      lastTx = Math.round(pos.x);
      lastTy = Math.round(pos.y);
      petEl.setStyle("transform", `translate3d(${lastTx}px, ${lastTy}px, 0)`).catch?.(() => {});
      savedVisiblePos = { ...pos };
      cfg.posX = pos.x;
      cfg.posY = pos.y;
      cachedPetRect = null;
      saveSettingsSoon();
      return;
    }

    if (ds.mode === "poke" && ds.downHit && rig) {
      const cx = typeof ev?.clientX === "number" ? ev.clientX : ds.startClientX;
      const cy = typeof ev?.clientY === "number" ? ev.clientY : ds.startClientY;
      const moved = Math.hypot(cx - ds.startClientX, cy - ds.startClientY);
      if (moved <= 8) {
        rig.handlePoke(ds.downHit, cx - ds.startClientX, cy - ds.startClientY);
        wakeLoop(1600);
      }
    }
  }

  const globalTarget = typeof rootDoc.addEventListener === "function" ? rootDoc : rootBody;
  if (!(await safeListen(globalTarget, "pointermove", onGlobalPointerMove))) {
    await safeListen(rootBody, "pointermove", onGlobalPointerMove);
  }
  if (!(await safeListen(globalTarget, "pointerup", onGlobalPointerUp))) {
    await safeListen(rootBody, "pointerup", onGlobalPointerUp);
  }
  await safeListen(globalTarget, "pointercancel", onGlobalPointerUp);

  await safeListen(petEl, "wheel", async (ev) => {
    if (unloaded || !cfg.enabled || !modelLoaded) return;
    const dy = typeof ev?.deltaY === "number" ? ev.deltaY : 0;
    if (!dy) return;
    await stepSizePreset(dy < 0 ? +1 : -1);
  });

  // ---------------------------------------------------------------------------
  // 9. Enhanced RisuAI 4-Color Loading Stage & Chat Hook Bridge
  //    Blue (preprocess/sub) -> thinking
  //    Red  (Hypa/memory)    -> working (NOT error!)
  //    Green (Main LLM)      -> thinking -> working
  //    Purple (TTS/post)     -> responding
  //    Output complete       -> responding (lip-sync) -> done -> auto-retreat
  // ---------------------------------------------------------------------------
  const registeredHooks = {
    inputScript: null,
    outputScript: null,
    beforeReq: null,
    afterReq: null,
    ttsPre: null,
    chatOutput: null,
    settingId: null,
  };

  let spinnerWatchTimer = null;
  let spinnerWatchStartedAt = 0;
  let lastSpinnerStage = "";

  function stopLoadingSpinnerWatch() {
    if (spinnerWatchTimer) {
      clearInterval(spinnerWatchTimer);
      spinnerWatchTimer = null;
    }
    lastSpinnerStage = "";
  }

  function applyLoadingStage(stage) {
    if (!rig || !modelLoaded || !cfg.chatSync || stage === lastSpinnerStage) return;
    lastSpinnerStage = stage;
    if (stage === "blue") {
      rig.setState("thinking");
    } else if (stage === "red") {
      rig.setState("working");
      showBubble("기억 정리 중…", 1800, "working");
    } else if (stage === "green") {
      if (rig.stateName !== "working") rig.setState("working");
    } else if (stage === "purple") {
      rig.setState("responding");
    }
    syncEdgeTabDot();
    wakeLoop(1800);
    if (uiBuilt) syncSettingsUI();
  }

  // Active-turn-only lightweight spinner color detector (0% idle CPU!)
  function startLoadingSpinnerWatch() {
    stopLoadingSpinnerWatch();
    if (unloaded || !cfg.chatSync || !cfg.enabled) return;
    spinnerWatchStartedAt = performance.now();
    spinnerWatchTimer = setInterval(async () => {
      if (unloaded || !cfg.chatSync || !rig || performance.now() - spinnerWatchStartedAt > 95000) {
        stopLoadingSpinnerWatch();
        return;
      }
      try {
        const sp = await rootDoc.querySelector('.loadmove, [class*="animate-spin"]');
        if (!sp) {
          // If spinner vanished after having been observed for >1.5s without output hook firing, settle cleanly
          if (lastSpinnerStage && performance.now() - spinnerWatchStartedAt > 1800) {
            stopLoadingSpinnerWatch();
          }
          return;
        }
        const cls = String((await sp.getClassName?.()) || "").toLowerCase();
        const styleStr = String((await sp.getStyleAttribute?.()) || "").toLowerCase();
        const sig = cls + " " + styleStr;
        if (/(purple|violet|fuchsia|#a855f7|#9333ea|#c084fc)/.test(sig)) {
          applyLoadingStage("purple");
        } else if (/(green|emerald|lime|#22c55e|#10b981|#16a34a)/.test(sig)) {
          applyLoadingStage("green");
        } else if (/(red|rose|crimson|#ef4444|#dc2626)/.test(sig)) {
          applyLoadingStage("red");
        } else if (/(blue|sky|cyan|indigo|#3b82f6|#2563eb)/.test(sig)) {
          applyLoadingStage("blue");
        }
      } catch (_) {}
    }, 500);
  }

  function isSubModelRequestType(reqType) {
    const t = String(reqType || "").toLowerCase();
    return Boolean(t && t !== "normal" && t !== "continue" && t !== "model");
  }

  function handleChatOutputText(text) {
    if (unloaded || !cfg.enabled || !cfg.chatSync || !modelLoaded || !rig) return;
    const now = performance.now();
    if (now - lastOutputHookAt < 900) return;
    lastOutputHookAt = now;
    startLipSyncFromText(text);
  }

  try {
    if (typeof api.addRisuScriptHandler === "function") {
      registeredHooks.inputScript = async (content) => {
        if (!unloaded && cfg.enabled && cfg.chatSync && modelLoaded && rig) {
          clearAutoHideTimer();
          rig.wakeFromSleep({ startle: false, playSfx: false });
          rig.setState("thinking");
          syncEdgeTabDot();
          wakeLoop(1800);
          startLoadingSpinnerWatch();
        }
        return content;
      };
      await api.addRisuScriptHandler("input", registeredHooks.inputScript);

      registeredHooks.outputScript = async (content) => {
        handleChatOutputText(typeof content === "string" ? content : "");
        return content;
      };
      await api.addRisuScriptHandler("output", registeredHooks.outputScript);
    }
  } catch (_) {}

  try {
    if (typeof api.addRisuReplacer === "function") {
      registeredHooks.beforeReq = async (messages, reqType) => {
        if (!unloaded && cfg.enabled && cfg.chatSync && modelLoaded && rig) {
          clearAutoHideTimer();
          if (doneReturnTimer) {
            clearTimeout(doneReturnTimer);
            doneReturnTimer = null;
          }
          if (workingEscalationTimer) clearTimeout(workingEscalationTimer);
          speechActive = false;

          const sub = isSubModelRequestType(reqType);
          const lowType = String(reqType || "").toLowerCase();
          if (sub) {
            // Sub-model / HypaMemory / Translator -> Blue/Red stage
            rig.setState(lowType.includes("mem") || lowType.includes("supa") || lowType.includes("hypa") ? "working" : "thinking");
          } else {
            // Main LLM (Green stage): brief thinking -> sustained working!
            rig.setState("thinking");
            workingEscalationTimer = setTimeout(() => {
              workingEscalationTimer = null;
              if (!unloaded && rig && rig.stateName === "thinking") {
                rig.setState("working");
                syncEdgeTabDot();
                wakeLoop(2000);
                if (uiBuilt) syncSettingsUI();
              }
            }, 2600);
          }
          syncEdgeTabDot();
          wakeLoop(2200);
          startLoadingSpinnerWatch();
          if (uiBuilt) syncSettingsUI();
        }
        return messages;
      };
      await api.addRisuReplacer("beforeRequest", registeredHooks.beforeReq);

      registeredHooks.afterReq = async (content, reqType) => {
        // Ignore sub-model / memory / translation responses so lip-sync only runs for the actual main reply!
        if (isSubModelRequestType(reqType)) {
          return content;
        }
        if (typeof content === "string" && content.trim().length > 0) {
          handleChatOutputText(content);
        } else if (!unloaded && cfg.enabled && cfg.chatSync && modelLoaded && rig) {
          stopLoadingSpinnerWatch();
          if (workingEscalationTimer) {
            clearTimeout(workingEscalationTimer);
            workingEscalationTimer = null;
          }
          rig.setState("error");
          syncEdgeTabDot();
          wakeLoop(2200);
          if (uiBuilt) syncSettingsUI();
        }
        return content;
      };
      await api.addRisuReplacer("afterRequest", registeredHooks.afterReq);
    }
  } catch (_) {}

  try {
    if (typeof api.addTTSPreprocessor === "function") {
      registeredHooks.ttsPre = async (ctx) => {
        if (!unloaded && cfg.enabled && cfg.chatSync && modelLoaded && rig) {
          applyLoadingStage("purple");
        }
        return ctx;
      };
      await api.addTTSPreprocessor(registeredHooks.ttsPre);
    }
  } catch (_) {}

  try {
    if (typeof api.addRisuChatListener === "function") {
      registeredHooks.chatOutput = async (arg) => {
        let txt = "";
        try {
          const msgs = arg?.chat?.message;
          if (Array.isArray(msgs) && msgs.length > 0) {
            const idx =
              typeof arg.messageIndex === "number" && msgs[arg.messageIndex] ? arg.messageIndex : msgs.length - 1;
            txt = String(msgs[idx]?.data || "");
          }
        } catch (_) {}
        handleChatOutputText(txt);
      };
      await api.addRisuChatListener("output", registeredHooks.chatOutput);
    }
  } catch (_) {}

  // ---------------------------------------------------------------------------
  // 10. Hardware Bezel UI (Anodized Titanium + Cockpit Slate, Ghost-Click Guard)
  // ---------------------------------------------------------------------------
  let perfNoticeTimer = null;

  function paintSliderTrack(slider) {
    if (!slider) return;
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 100);
    const val = Number(slider.value || 0);
    const pct = Math.max(0, Math.min(100, ((val - min) / Math.max(1e-6, max - min)) * 100));
    slider.style.background = `linear-gradient(to right, var(--accent-active) 0%, var(--accent-active) ${pct}%, var(--surface-track) ${pct}%, var(--surface-track) 100%)`;
  }

  function updatePerfHud() {
    if (!uiBuilt || !settingsOpen) return;
    const el = document.getElementById("ac-perf");
    if (el) {
      const fmt = cfg.losslessFrame || !SUPPORTS_WEBP_ENCODE ? "PNG" : "WebP";
      el.textContent = `${perf.fps} fps · ${renderW}×${renderH} · ${perf.frameKb} KB · ${fmt}`;
    }
  }

  function showPerfFeedback(msg) {
    const el = document.getElementById("ac-perf-toast");
    if (!el) return;
    if (perfNoticeTimer) clearTimeout(perfNoticeTimer);
    el.textContent = msg;
    el.classList.add("show");
    perfNoticeTimer = setTimeout(() => {
      perfNoticeTimer = null;
      el.classList.remove("show");
    }, 2200);
  }

  function openSubpage(pageId, title) {
    activeSubpage = pageId;
    const panel = document.getElementById("ac-panel");
    const subTitle = document.getElementById("ac-sub-title");
    if (subTitle) subTitle.textContent = title || "";
    document.querySelectorAll(".nav-page").forEach((p) => {
      p.classList.toggle("active", p.getAttribute("data-page") === pageId);
    });
    if (panel) panel.classList.add("in-subpage");
    syncSettingsUI();
  }

  function closeSubpage() {
    activeSubpage = null;
    const panel = document.getElementById("ac-panel");
    if (panel) panel.classList.remove("in-subpage");
    syncSettingsUI();
  }

  function applyPanelTheme() {
    if (!uiBuilt) return;
    const panel = document.getElementById("ac-panel");
    if (panel) {
      if (cfg.theme === "dark") panel.setAttribute("data-theme", "dark");
      else panel.removeAttribute("data-theme");
    }
    document.body.style.background =
      cfg.theme === "dark" ? "rgba(8, 11, 16, 0.56)" : "rgba(15, 23, 42, 0.32)";
  }

  function syncSettingsUI() {
    if (!uiBuilt) return;
    applyPanelTheme();

    const hasSuitFinish = Boolean(engine.features?.suitFinish);
    const curState = rig?.stateName || "idle";
    const activePreset = detectPerfPreset();
    const nearStep = findNearestSizeStep(cfg.scale);

    const charSegEl = document.getElementById("ac-char-seg");
    if (charSegEl) {
      charSegEl.innerHTML = getAllCharacters()
        .map(
          (c) =>
            `<button data-ac-char="${escHtml(c.id)}" class="seg-btn${c.id === currentCharId ? " active" : ""}">${escHtml(c.label)}</button>`
        )
        .join("");
    }
    document.querySelectorAll("[data-ac-cam]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-cam") === cfg.camera)
    );
    document.querySelectorAll("[data-ac-theme]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-theme") === cfg.theme)
    );
    document.querySelectorAll("[data-ac-qset]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-qset") === activePreset)
    );
    document.querySelectorAll("[data-ac-idlemode]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-idlemode") === cfg.idleMode)
    );
    document.querySelectorAll("[data-ac-retreat]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-retreat") === cfg.retreatStyle)
    );
    document.querySelectorAll("[data-ac-size]").forEach((b) => {
      const key = b.getAttribute("data-ac-size");
      b.classList.toggle("active", key === nearStep.key && Math.abs(nearStep.scale - Number(cfg.scale)) < 0.04);
    });
    document.querySelectorAll("[data-ac-state]").forEach((b) =>
      b.classList.toggle("active", b.getAttribute("data-ac-state") === curState)
    );

    const customBadge = document.getElementById("ac-qset-custom");
    if (customBadge) customBadge.style.display = activePreset === "custom" ? "inline-flex" : "none";

    const setSw = (id, on) => {
      const el = document.getElementById(id);
      if (el) el.setAttribute("aria-checked", on ? "true" : "false");
    };
    setSw("ac-sw-alerts", cfg.sfxAlertsOnly);
    setSw("ac-sw-autohide", cfg.autoHideAfterReply);
    setSw("ac-sw-gaze", cfg.gazeFollow);
    setSw("ac-sw-chat", cfg.chatSync);
    setSw("ac-sw-lip", cfg.lipSync);
    setSw("ac-sw-bubbles", cfg.bubbles);
    setSw("ac-sw-rim", cfg.rimEnabled);
    setSw("ac-sw-sleep", cfg.autoSleep);
    setSw("ac-sw-lossless", cfg.losslessFrame);

    const audioRow = document.getElementById("ac-audio-row");
    const alertsRow = document.getElementById("ac-sw-alerts");
    const muteBtn = document.getElementById("ac-mute-btn");
    const volSlider = document.getElementById("ac-vol");
    const volPct = document.getElementById("ac-vol-v");
    const muted = !cfg.sfxEnabled || Number(cfg.sfxVolume) <= 0.005;
    if (audioRow) audioRow.classList.toggle("muted", muted);
    if (alertsRow) alertsRow.classList.toggle("dimmed", muted);
    if (muteBtn) {
      muteBtn.classList.toggle("muted", muted);
      muteBtn.innerHTML = muted ? SVG.volOff : SVG.volOn;
    }
    if (volSlider) {
      volSlider.value = String(cfg.sfxVolume);
      paintSliderTrack(volSlider);
    }
    if (volPct) volPct.textContent = `${Math.round(Number(cfg.sfxVolume) * 100)}%`;

    const setSl = (id, vid, val, fmt) => {
      const sl = document.getElementById(id);
      const ve = document.getElementById(vid);
      if (sl) {
        sl.value = String(val);
        paintSliderTrack(sl);
      }
      if (ve) ve.textContent = fmt(val);
    };
    setSl("ac-phys", "ac-phys-v", cfg.physicsStrength, (v) => `${Math.round(Number(v) * 100)}%`);
    setSl("ac-glow", "ac-glow-v", cfg.eyeGlow ?? 1.0, (v) => `${Math.round(Number(v) * 100)}%`);
    setSl("ac-peek-amt", "ac-peek-amt-v", cfg.retreatPeekAmount ?? 0.35, (v) => `${Math.round(Number(v) * 100)}%`);
    setSl("ac-rim-int", "ac-rim-int-v", cfg.rimIntensity, (v) => `${Math.round(Number(v) * 100)}%`);
    setSl("ac-smooth", "ac-smooth-v", cfg.suitSmooth, (v) => `${Math.round(Number(v) * 100)}%`);
    setSl("ac-pattern", "ac-pattern-v", cfg.suitPattern, (v) => `${Math.round(Number(v) * 100)}%`);

    const peekSlGroup = document.getElementById("ac-peek-sl-group");
    if (peekSlGroup) peekSlGroup.classList.toggle("dimmed", cfg.retreatStyle !== "peek");
    const rimSlGroup = document.getElementById("ac-rim-sl-group");
    if (rimSlGroup) rimSlGroup.classList.toggle("dimmed", !cfg.rimEnabled);
    const idleFpsRow = document.getElementById("ac-ifps-row");
    if (idleFpsRow) idleFpsRow.style.opacity = cfg.idleMode === "always" ? "1" : "0.42";
    const suitGroup = document.getElementById("ac-suit-group");
    if (suitGroup) suitGroup.style.display = hasSuitFinish ? "flex" : "none";

    const setSel = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = String(v);
    };
    setSel("ac-res", cfg.resPreset);
    setSel("ac-afps", cfg.activeFps);
    setSel("ac-ifps", cfg.idleFps);
    setSel("ac-tx", cfg.transferMode);

    const camLabels = { full: "전신", upper: "상반신", face: "얼굴 확대" };
    const idleModeLabels = { burst: "간헐 모션", off: "완전 절전", always: `상시 ${cfg.idleFps}fps` };
    const charLabel = modelLoaded
      ? getCharMeta(currentCharId)?.label || currentCharId
      : "에셋 미설치";
    const setText = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setText("ac-size-home-v", `${Number(cfg.scale).toFixed(2)}×`);
    setText("ac-size-sub-v", `${Number(cfg.scale).toFixed(2)}× · ${renderW}×${renderH}`);
    setText("ac-sum-char", modelLoaded ? `${charLabel} · ${camLabels[cfg.camera] || cfg.camera}` : "다운로드 필요");
    setText("ac-sum-perf", `${idleModeLabels[cfg.idleMode]} · ${cfg.activeFps}fps`);
    setText("ac-sum-fx", `${cfg.retreatStyle === "hide" ? "완전 숨김" : "부분 숨김"}${cfg.autoHideAfterReply ? " · 자동" : ""}`);
    setText("ac-sum-chat", STATE_LABELS[curState] || curState);

    const hideFooterBtn = document.getElementById("ac-footer-toggle");
    if (hideFooterBtn) {
      hideFooterBtn.textContent = cfg.enabled ? "컴패니언 끄기" : "컴패니언 켜기";
      hideFooterBtn.classList.toggle("danger", cfg.enabled);
    }

    const assetCard = document.getElementById("ac-asset-card");
    const assetListEl = document.getElementById("ac-asset-list");
    if (assetCard && assetListEl) {
      assetCard.style.display = "flex";
      assetListEl.innerHTML = getAllCharacters()
        .map((c) => {
          const installed = isCharInstalled(c.id);
          const busy = Boolean(assetBusyMap[c.id]);
          const active = modelLoaded && currentCharId === c.id;
          const updatable = hasCharUpdate(c.id);
          const canDelete = IS_REMOTE_ASSET_MODE || c.isCustom;
          const kb = assetIndex[c.id]?.kb || c.kb || 0;
          const statusTxt = busy
            ? "다운로드 중…"
            : active
              ? updatable
                ? "사용 중 · 업데이트 가능"
                : c.isCustom
                  ? "사용 중 · 커스텀"
                  : "사용 중"
              : installed
                ? updatable
                  ? "설치됨 · 업데이트 가능"
                  : `${c.isCustom ? "커스텀" : "설치됨"}${kb ? ` · ${kb} KB` : ""}`
                : `미설치${kb ? ` · 약 ${kb} KB` : ""}`;
          const actionBtns = busy
            ? `<button class="mini-pill-btn" disabled>받는 중…</button>`
            : !installed
              ? `<button data-ac-dl="${escHtml(c.id)}" class="mini-pill-btn primary">${SVG.download}<span>다운로드</span></button>`
              : `${updatable ? `<button data-ac-dl="${escHtml(c.id)}" class="mini-pill-btn primary">업데이트</button>` : ""}` +
                `${!active ? `<button data-ac-use="${escHtml(c.id)}" class="mini-pill-btn">선택</button>` : ""}` +
                `${canDelete ? `<button data-ac-rm="${escHtml(c.id)}" class="ghost-icon-btn" title="로컬 에셋 삭제">${SVG.trash}</button>` : ""}`;
          return `<div class="asset-row"><div class="asset-meta"><strong>${escHtml(c.label)}</strong><span>${escHtml(statusTxt)}</span></div><div class="asset-actions">${actionBtns}</div></div>`;
        })
        .join("");
    }

    const skinSeg = document.getElementById("ac-skin-seg");
    const skinDelBtn = document.getElementById("ac-skin-del");
    if (skinSeg) {
      const activeVar = engine.getVariant?.() || "standard";
      const charSkins = skinIndex.filter((s) => s.character === currentCharId);
      const btns = [
        `<button data-ac-var="standard" class="seg-btn${activeVar === "standard" ? " active" : ""}">기본</button>`,
        ...charSkins.map(
          (s) =>
            `<button data-ac-var="${escHtml(s.id)}" class="seg-btn${activeVar === s.id ? " active" : ""}">${escHtml(s.label || s.id)}</button>`
        ),
      ];
      skinSeg.innerHTML = btns.join("");
      if (skinDelBtn) skinDelBtn.style.display = activeVar !== "standard" ? "inline-flex" : "none";
    }

    updatePerfHud();
  }

  function buildSettingsUI() {
    document.documentElement.style.cssText = "margin:0;padding:0;height:100%;background:transparent;";
    document.body.style.cssText =
      'margin:0;padding:16px;min-height:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(15,23,42,0.32);font-family:"Pretendard",system-ui,-apple-system,"Segoe UI","Malgun Gothic",sans-serif;' +
      'font-weight:500;-webkit-font-smoothing:antialiased;user-select:none;';

    const charBtnsHtml = EMBEDDED_DATA.characters
      .map((c) => `<button data-ac-char="${c.id}" class="seg-btn">${c.label}</button>`)
      .join("");

    const sizeBtnsHtml = SIZE_STEPS.map(
      (s) => `<button data-ac-size="${s.key}" class="seg-btn size-step-btn" title="${s.w}×${s.h}">${s.label}</button>`
    ).join("");

    const stateBtnsHtml = STATE_ORDER.map(
      (st) =>
        `<button data-ac-state="${st}" class="state-pill"><span class="st-dot" style="background:var(--status-${st})"></span><span>${STATE_LABELS[st]}</span></button>`
    ).join("");

    const panel = document.createElement("div");
    panel.id = "ac-panel";
    panel.className = "panel";
    if (cfg.theme === "dark") panel.setAttribute("data-theme", "dark");

    panel.innerHTML = `
      <div class="panel-topbar">
        <span class="panel-brand">Agent Companion</span>
        <button id="ac-close" class="ghost-icon-btn" title="닫기">${SVG.close}</button>
      </div>

      <div class="panel-nav-viewport">
        <div class="nav-layer nav-root">
          <div class="panel-scroll">
            <div class="panel-section">
              <div class="section-header">
                <span class="section-title">효과음 (SFX)</span>
              </div>
              <div id="ac-audio-row" class="audio-row">
                <button id="ac-mute-btn" class="mute-btn" title="효과음 음소거 전환">${SVG.volOn}</button>
                <input id="ac-vol" class="graphite-slider" type="range" min="0" max="1" step="0.02" />
                <span id="ac-vol-v" class="audio-pct">38%</span>
              </div>
              <button id="ac-sw-alerts" class="switch-row" role="switch" aria-checked="true" title="알림음과 상호작용 효과음만 재생 (대기·작업 상태음 끄기)">
                <span>알림음만 재생</span>
                <span class="switch-pill"></span>
              </button>
            </div>

            <div class="panel-section">
              <div class="slider-head">
                <span class="section-title">표시 크기</span>
                <span id="ac-size-home-v">1.05×</span>
              </div>
              <div class="segmented">${sizeBtnsHtml}</div>
            </div>

            <div class="nav-menu-card">
              <button class="nav-menu-row" data-nav="appearance" data-nav-title="캐릭터 · 화면">
                <span class="nav-row-left">${SVG.user}<span>캐릭터 · 화면</span></span>
                <span class="nav-row-right"><span id="ac-sum-char">Mecha-Shark · 전신</span>${SVG.chevron}</span>
              </button>
              <button class="nav-menu-row" data-nav="perf" data-nav-title="성능 · 프레임">
                <span class="nav-row-left">${SVG.gauge}<span>성능 · 프레임</span></span>
                <span class="nav-row-right"><span id="ac-sum-perf">간헐 모션 · 60fps</span>${SVG.chevron}</span>
              </button>
              <button class="nav-menu-row" data-nav="effects" data-nav-title="숨기기 · 효과">
                <span class="nav-row-left">${SVG.sparkles}<span>숨기기 · 효과</span></span>
                <span class="nav-row-right"><span id="ac-sum-fx">부분 숨김 · 자동</span>${SVG.chevron}</span>
              </button>
              <button class="nav-menu-row" data-nav="chat" data-nav-title="채팅 연동 · 상태">
                <span class="nav-row-left">${SVG.chat}<span>채팅 연동 · 상태</span></span>
                <span class="nav-row-right"><span id="ac-sum-chat">대기</span>${SVG.chevron}</span>
              </button>
              <button class="nav-menu-row" data-nav="help" data-nav-title="조작법 · 정보">
                <span class="nav-row-left">${SVG.info}<span>조작법 · 정보</span></span>
                <span class="nav-row-right">${SVG.chevron}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="nav-layer nav-sub">
          <div class="nav-sub-header">
            <button id="ac-back" class="nav-back-btn" title="뒤로">${SVG.back}</button>
            <span id="ac-sub-title" class="nav-sub-title"></span>
          </div>
          <div class="panel-scroll">
            <div class="nav-page" data-page="appearance">
              <div class="panel-section">
                <div class="section-header"><span class="section-title">캐릭터</span></div>
                <div id="ac-char-seg" class="segmented">${charBtnsHtml}</div>
              </div>

              <div id="ac-asset-card" class="sub-card" style="display:none;">
                <div class="section-header">
                  <span class="sub-card-title">캐릭터 에셋 (기기 로컬 저장)</span>
                  <button id="ac-asset-import" class="ghost-btn" title="로컬 assets-*.json 파일에서 직접 불러오기">${SVG.upload}<span>파일</span></button>
                </div>
                <div id="ac-asset-list" class="asset-list"></div>
                <input id="ac-asset-file" type="file" accept=".json,application/json" style="display:none;" />
                <div id="ac-asset-toast" class="perf-toast"></div>
              </div>

              <div class="panel-section">
                <div class="section-header">
                  <span class="section-title">캐릭터 스킨</span>
                  <div style="display:flex;align-items:center;gap:4px;">
                    <button id="ac-skin-del" class="ghost-icon-btn" title="선택한 외부 스킨 삭제" style="display:none;">${SVG.trash}</button>
                    <button id="ac-skin-import" class="ghost-btn" title="외부 스킨 파일(.json / 이미지) 불러오기">${SVG.upload}<span>불러오기</span></button>
                  </div>
                </div>
                <div id="ac-skin-seg" class="segmented">
                  <button data-ac-var="standard" class="seg-btn active">기본</button>
                </div>
                <input id="ac-skin-file" type="file" accept=".json,application/json,image/webp,image/png" style="display:none;" />
                <div id="ac-skin-toast" class="perf-toast"></div>
              </div>

              <div class="panel-section">
                <div class="section-header">
                  <span class="section-title">카메라 구도</span>
                  <button id="ac-reset-pos" class="ghost-btn" title="위치 초기화">${SVG.reset}<span>위치 초기화</span></button>
                </div>
                <div class="segmented">
                  <button data-ac-cam="full" class="seg-btn">전신</button>
                  <button data-ac-cam="upper" class="seg-btn">상반신</button>
                  <button data-ac-cam="face" class="seg-btn">얼굴 확대</button>
                </div>
              </div>

              <div class="sub-card">
                <div class="slider-head">
                  <span>표시 크기</span>
                  <span id="ac-size-sub-v">1.05× · 600×800</span>
                </div>
                <div class="segmented">${sizeBtnsHtml}</div>
              </div>

              <details class="compact-disclosure">
                <summary>
                  <span>세부 외형</span>
                  <span class="acc-chevron">${SVG.chevron}</span>
                </summary>
                <div class="compact-disclosure-body">
                  <div class="compact-slider-row">
                    <div class="slider-head"><span>물리 강도</span><span id="ac-phys-v">100%</span></div>
                    <input id="ac-phys" class="graphite-slider" type="range" min="0" max="1.5" step="0.05" />
                  </div>
                  <div class="compact-slider-row">
                    <div class="slider-head"><span>눈 발광</span><span id="ac-glow-v">100%</span></div>
                    <input id="ac-glow" class="graphite-slider" type="range" min="0.4" max="2.0" step="0.05" />
                  </div>
                  <div id="ac-suit-group" style="display:flex;flex-direction:column;gap:12px;">
                    <div class="compact-slider-row">
                      <div class="slider-head"><span>슈트 매끈함</span><span id="ac-smooth-v">78%</span></div>
                      <input id="ac-smooth" class="graphite-slider" type="range" min="0" max="1" step="0.02" />
                    </div>
                    <div class="compact-slider-row">
                      <div class="slider-head"><span>슈트 패턴</span><span id="ac-pattern-v">65%</span></div>
                      <input id="ac-pattern" class="graphite-slider" type="range" min="0" max="1" step="0.02" />
                    </div>
                  </div>
                  <div class="compact-reset-row">
                    <button id="ac-reset-vis" class="ghost-btn">${SVG.reset}<span>초기화</span></button>
                  </div>
                </div>
              </details>
            </div>

            <div class="nav-page" data-page="perf">
              <div class="panel-section">
                <div class="section-header">
                  <span class="section-title">성능 프리셋</span>
                  <span id="ac-qset-custom" class="custom-chip" style="display:none;">사용자 지정</span>
                </div>
                <div class="segmented">
                  <button data-ac-qset="burst" class="seg-btn">간헐 모션</button>
                  <button data-ac-qset="eco" class="seg-btn">완전 절전</button>
                  <button data-ac-qset="live" class="seg-btn">상시 재생</button>
                </div>
                <div id="ac-perf-toast" class="perf-toast"></div>
              </div>

              <div class="sub-card">
                <div class="sub-card-title">대기 동작 방식</div>
                <div class="segmented">
                  <button data-ac-idlemode="burst" class="seg-btn">간헐 모션</button>
                  <button data-ac-idlemode="off" class="seg-btn">정지</button>
                  <button data-ac-idlemode="always" class="seg-btn">상시 재생</button>
                </div>
                <div class="hint-line">평소에는 멈춰 있다가 가끔 눈 깜빡임이나 호흡·꼬리 움직임만 30fps로 재생합니다.</div>
              </div>

              <div class="sub-card">
                <div class="sel-row">
                  <span>렌더 해상도</span>
                  <select id="ac-res" class="skin-select compact">
                    <option value="auto">크기에 맞춤</option>
                    <option value="low">390×520</option>
                    <option value="med">480×640</option>
                    <option value="high">600×800</option>
                    <option value="ultra">720×960</option>
                  </select>
                </div>
                <div class="sel-row">
                  <span>동작 · 터치 시 FPS</span>
                  <select id="ac-afps" class="skin-select compact">
                    <option value="30">30 fps</option>
                    <option value="45">45 fps</option>
                    <option value="60">60 fps</option>
                  </select>
                </div>
                <div id="ac-ifps-row" class="sel-row">
                  <span>대기 시 FPS</span>
                  <select id="ac-ifps" class="skin-select compact">
                    <option value="15">15 fps</option>
                    <option value="24">24 fps</option>
                    <option value="30">30 fps</option>
                    <option value="45">45 fps</option>
                  </select>
                </div>
                <div class="sel-row">
                  <span>프레임 전송</span>
                  <select id="ac-tx" class="skin-select compact">
                    <option value="auto">자동</option>
                    <option value="bg">CSS 배경</option>
                    <option value="img">IMG 태그</option>
                  </select>
                </div>
                <button id="ac-sw-lossless" class="switch-row" role="switch" aria-checked="false">
                  <span>무손실 PNG 프레임</span>
                  <span class="switch-pill"></span>
                </button>
              </div>

              <div class="telemetry-bar" id="ac-perf">측정 중…</div>
            </div>

            <div class="nav-page" data-page="effects">
              <div class="sub-card">
                <div class="section-header">
                  <span class="sub-card-title">숨김 방식</span>
                  <button id="ac-test-peek" class="mini-pill-btn">미리보기</button>
                </div>
                <div class="segmented">
                  <button data-ac-retreat="peek" class="seg-btn">부분 숨김</button>
                  <button data-ac-retreat="hide" class="seg-btn">완전 숨김</button>
                </div>
                <div id="ac-peek-sl-group" class="slider-group">
                  <div class="slider-head"><span>부분 숨김 시 노출</span><span id="ac-peek-amt-v">35%</span></div>
                  <input id="ac-peek-amt" class="graphite-slider" type="range" min="0.15" max="0.65" step="0.05" />
                </div>
                <button id="ac-sw-autohide" class="switch-row" role="switch" aria-checked="true">
                  <span>응답 완료 후 자동 숨김</span>
                  <span class="switch-pill"></span>
                </button>
                <div class="hint-line">하단 모서리를 잡고 화면 끝으로 밀면 숨겨집니다. 다시 누르면 원래 자리로 돌아옵니다.</div>
              </div>

              <div class="sub-card">
                <button id="ac-sw-rim" class="switch-row" role="switch" aria-checked="true">
                  <span>화면 빛 반사</span>
                  <span class="switch-pill"></span>
                </button>
                <div id="ac-rim-sl-group" class="slider-group">
                  <div class="slider-head"><span>빛 반사 강도</span><span id="ac-rim-int-v">35%</span></div>
                  <input id="ac-rim-int" class="graphite-slider" type="range" min="0" max="1" step="0.05" />
                </div>
              </div>

              <div class="sub-card">
                <button id="ac-sw-gaze" class="switch-row" role="switch" aria-checked="true">
                  <span>커서 시선 추적</span>
                  <span class="switch-pill"></span>
                </button>
                <button id="ac-sw-sleep" class="switch-row" role="switch" aria-checked="true">
                  <span>장시간 미사용 시 졸음</span>
                  <span class="switch-pill"></span>
                </button>
              </div>
            </div>

            <div class="nav-page" data-page="chat">
              <div class="sub-card">
                <button id="ac-sw-chat" class="switch-row" role="switch" aria-checked="true">
                  <span>채팅 · 로딩 상태 연동</span>
                  <span class="switch-pill"></span>
                </button>
                <button id="ac-sw-lip" class="switch-row" role="switch" aria-checked="true">
                  <span>대화 립싱크</span>
                  <span class="switch-pill"></span>
                </button>
                <button id="ac-sw-bubbles" class="switch-row" role="switch" aria-checked="true">
                  <span>상태 말풍선 표시</span>
                  <span class="switch-pill"></span>
                </button>
                <div class="hint-line">로딩 단계에 맞춰 생각 중·작업 중·응답 중 표정이 바뀝니다.</div>
              </div>

              <div class="sub-card">
                <div class="section-header">
                  <span class="sub-card-title">상태 미리보기</span>
                  <button id="ac-test-lip" class="mini-pill-btn">립싱크 테스트</button>
                </div>
                <div class="state-grid">${stateBtnsHtml}</div>
              </div>
            </div>

            <div class="nav-page" data-page="help">
              <div class="sub-card help-list">
                <div class="help-item"><strong>우측 상단 톱니바퀴</strong><span>설정 열기</span></div>
                <div class="help-item"><strong>하단 모서리 드래그</strong><span>이동 · 화면 끝으로 숨김</span></div>
                <div class="help-item"><strong>숨김 상태 터치</strong><span>원래 위치로 복귀</span></div>
                <div class="help-item"><strong>클릭 · 터치</strong><span>찌르기</span></div>
                <div class="help-item"><strong>머리 · 지느러미 · 뿔</strong><span>쓰다듬기</span></div>
                <div class="help-item"><strong>몸통 · 팔 · 꼬리</strong><span>문지르기</span></div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="panel-footer">
        <div class="segmented compact theme-toggle" title="테마 전환 (Anodized Titanium / Cockpit Slate)">
          <button data-ac-theme="light" class="seg-btn" title="라이트 (Anodized Titanium)">${SVG.sun}</button>
          <button data-ac-theme="dark" class="seg-btn" title="다크 (Cockpit Slate)">${SVG.moon}</button>
        </div>
        <button id="ac-footer-toggle" class="ghost-btn danger">컴패니언 끄기</button>
      </div>

      <style>
        .panel {
          --bg-panel: rgba(229, 234, 241, 0.94);
          --surface-track: #ced6e2;
          --surface-card: #edf1f7;
          --surface-elevated: #ffffff;
          --surface-hover: #dce3ee;
          --border-panel: rgba(15, 23, 42, 0.18);
          --border-subtle: rgba(15, 23, 42, 0.10);
          --border-control: #b6c2d2;
          --text-primary: #0f172a;
          --text-secondary: #334155;
          --text-muted: #64748b;
          --accent-active: #2563eb;
          --accent-hover: #1d4ed8;
          --accent-thumb: #ffffff;
          --accent-danger: #dc2626;
          --accent-danger-bg: #fee2e2;
          --accent-danger-label: #dc2626;
          --shadow-panel: 0 12px 28px rgba(15, 23, 42, 0.22);
          --shadow-pill: 0 1px 2px rgba(15, 23, 42, 0.08);
          --shadow-thumb: 0 1px 3px rgba(15, 23, 42, 0.24);
          --scrollbar-thumb: #94a3b8;
          --status-idle: #64748b;
          --status-drowsy: #2563eb;
          --status-sleeping: #4f46e5;
          --status-thinking: #7c3aed;
          --status-working: #d97706;
          --status-waiting: #ca8a04;
          --status-responding: #0284c7;
          --status-done: #16a34a;
          --status-error: #dc2626;

          width: min(344px, 100%);
          height: min(560px, 90vh);
          border-radius: 14px;
          background: var(--bg-panel);
          border: 1px solid var(--border-panel);
          box-shadow: var(--shadow-panel);
          color: var(--text-primary);
          display: flex;
          flex-direction: column;
          overflow: hidden;
          color-scheme: light;
        }
        .panel[data-theme="dark"] {
          --bg-panel: rgba(34, 40, 50, 0.94);
          --surface-track: #171c24;
          --surface-card: #2b3340;
          --surface-elevated: #414c5e;
          --surface-hover: #333c4b;
          --border-panel: rgba(255, 255, 255, 0.18);
          --border-subtle: rgba(255, 255, 255, 0.09);
          --border-control: #4b5563;
          --text-primary: #ffffff;
          --text-secondary: #cbd5e1;
          --text-muted: #94a3b8;
          --accent-active: #3b82f6;
          --accent-hover: #60a5fa;
          --accent-danger: #ef4444;
          --accent-danger-bg: #451a1a;
          --accent-danger-label: #fca5a5;
          --shadow-panel: 0 12px 28px rgba(0, 0, 0, 0.44);
          --shadow-pill: 0 1px 2px rgba(0, 0, 0, 0.24);
          --shadow-thumb: 0 1px 3px rgba(0, 0, 0, 0.36);
          --scrollbar-thumb: #64748b;
          --status-idle: #9aa2b1;
          --status-drowsy: #60a5fa;
          --status-sleeping: #818cf8;
          --status-thinking: #a78bfa;
          --status-working: #f59e0b;
          --status-waiting: #eab308;
          --status-responding: #38bdf8;
          --status-done: #22c55e;
          --status-error: #ef4444;
          color-scheme: dark;
        }
        .panel * { box-sizing: border-box; }
        .panel-topbar {
          flex: 0 0 auto;
          height: 42px;
          padding: 0 10px 0 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-bottom: 1px solid var(--border-subtle);
        }
        .panel-brand { font-size: 13.5px; font-weight: 600; color: var(--text-primary); letter-spacing: -0.01em; }
        .panel-nav-viewport { position: relative; flex: 1 1 auto; min-height: 0; overflow: hidden; }
        .nav-layer {
          position: absolute;
          inset: 0;
          display: flex;
          flex-direction: column;
          min-height: 0;
          transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
        }
        .nav-layer.nav-root { transform: translateX(0); opacity: 1; }
        .panel.in-subpage .nav-layer.nav-root { transform: translateX(-22%); opacity: 0; pointer-events: none; }
        .nav-layer.nav-sub { transform: translateX(100%); opacity: 0; pointer-events: none; }
        .panel.in-subpage .nav-layer.nav-sub { transform: translateX(0); opacity: 1; pointer-events: auto; }
        .nav-sub-header {
          flex: 0 0 auto;
          height: 40px;
          padding: 0 12px 0 8px;
          display: flex;
          align-items: center;
          gap: 6px;
          border-bottom: 1px solid var(--border-subtle);
        }
        .nav-back-btn {
          appearance: none;
          border: none;
          background: transparent;
          width: 28px;
          height: 28px;
          border-radius: 7px;
          color: var(--text-secondary);
          cursor: pointer;
          display: grid;
          place-items: center;
        }
        .nav-back-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
        .nav-sub-title { font-size: 13.5px; font-weight: 600; color: var(--text-primary); }
        .panel-scroll {
          flex: 1 1 auto;
          min-height: 0;
          overflow-y: auto;
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 14px;
          scrollbar-width: thin;
          scrollbar-color: var(--scrollbar-thumb) transparent;
        }
        .panel-scroll > * { flex-shrink: 0; }
        .panel-scroll::-webkit-scrollbar { width: 6px; }
        .panel-scroll::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
        .panel-section { display: flex; flex-direction: column; gap: 8px; }
        .section-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; }
        .section-title { font-size: 12.5px; font-weight: 600; color: var(--text-secondary); }
        .ghost-btn, .ghost-icon-btn {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--text-secondary);
          border-radius: 7px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          font-family: inherit;
          font-size: 12px;
          font-weight: 600;
          transition: background 0.14s ease, color 0.14s ease;
        }
        .ghost-btn { height: 28px; padding: 0 9px; }
        .ghost-icon-btn { width: 28px; height: 28px; padding: 0; }
        .ghost-btn:hover, .ghost-icon-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
        .ghost-btn.danger { background: var(--accent-danger-bg); color: var(--accent-danger-label); }
        .ghost-btn.danger:hover { background: var(--accent-danger); color: #ffffff; }
        .segmented {
          display: grid;
          grid-auto-flow: column;
          grid-auto-columns: 1fr;
          gap: 3px;
          padding: 3px;
          border-radius: 10px;
          background: var(--surface-track);
        }
        .segmented.compact { display: inline-grid; grid-auto-columns: auto; border-radius: 9px; }
        .seg-btn {
          appearance: none;
          border: 1px solid transparent;
          background: transparent;
          color: var(--text-secondary);
          height: 30px;
          padding: 0 4px;
          border-radius: 7px;
          font-family: inherit;
          font-size: 12.5px;
          font-weight: 500;
          cursor: pointer;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
        }
        .size-step-btn { font-size: 11.5px; font-variant-numeric: tabular-nums; }
        .segmented.theme-toggle .seg-btn { width: 28px; height: 24px; padding: 0; display: grid; place-items: center; border-radius: 6px; }
        .seg-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
        .seg-btn.active {
          background: var(--surface-elevated);
          border-color: var(--border-control);
          box-shadow: var(--shadow-pill);
          color: var(--text-primary);
          font-weight: 600;
        }
        .switch-row {
          appearance: none;
          border: none;
          background: transparent;
          width: 100%;
          min-height: 34px;
          padding: 0 4px;
          border-radius: 7px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          cursor: pointer;
          font-family: inherit;
          color: var(--text-primary);
          font-size: 13px;
          font-weight: 500;
          text-align: left;
          transition: background 0.14s ease;
        }
        .switch-row:hover { background: var(--surface-hover); }
        .switch-row.dimmed { opacity: 0.42; pointer-events: none; }
        .switch-pill {
          position: relative;
          width: 36px;
          height: 20px;
          border-radius: 999px;
          background: var(--surface-track);
          border: 1px solid var(--border-control);
          flex-shrink: 0;
          transition: background 0.16s ease, border-color 0.16s ease;
        }
        .switch-pill::after {
          content: "";
          position: absolute;
          top: 2px;
          left: 2px;
          width: 14px;
          height: 14px;
          border-radius: 50%;
          background: var(--accent-thumb);
          box-shadow: var(--shadow-thumb);
          transition: transform 0.16s ease;
        }
        .switch-row[aria-checked="true"] .switch-pill { background: var(--accent-active); border-color: var(--accent-active); }
        .switch-row[aria-checked="true"]:hover .switch-pill { background: var(--accent-hover); border-color: var(--accent-hover); }
        .switch-row[aria-checked="true"] .switch-pill::after { transform: translateX(16px); }
        .audio-row { display: flex; align-items: center; gap: 8px; }
        .mute-btn {
          appearance: none;
          border: 1px solid transparent;
          width: 28px;
          height: 28px;
          border-radius: 7px;
          background: transparent;
          color: var(--text-secondary);
          cursor: pointer;
          display: grid;
          place-items: center;
          flex-shrink: 0;
        }
        .mute-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
        .mute-btn.muted { background: var(--surface-track); border-color: var(--border-control); color: var(--text-muted); }
        .audio-row.muted .graphite-slider, .audio-row.muted .audio-pct { opacity: 0.4; }
        .audio-pct { width: 38px; text-align: right; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--text-primary); flex-shrink: 0; }
        input[type="range"].graphite-slider {
          -webkit-appearance: none;
          appearance: none;
          width: 100%;
          height: 5px;
          border-radius: 999px;
          background: var(--surface-track);
          outline: none;
          cursor: pointer;
        }
        input[type="range"].graphite-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 14px;
          height: 14px;
          border-radius: 50%;
          background: var(--accent-thumb);
          border: 1px solid var(--border-control);
          box-shadow: var(--shadow-thumb);
          cursor: pointer;
        }
        .slider-group { display: flex; flex-direction: column; gap: 6px; }
        .slider-group.dimmed { opacity: 0.42; pointer-events: none; }
        .slider-head { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; color: var(--text-secondary); }
        .slider-head span:last-child { color: var(--text-primary); font-variant-numeric: tabular-nums; font-weight: 600; font-size: 12px; }
        .hint-line { font-size: 11.5px; line-height: 1.45; color: var(--text-muted); padding: 0 4px; }
        .nav-menu-card { border-radius: 10px; background: var(--surface-card); overflow: hidden; display: flex; flex-direction: column; }
        .nav-menu-row {
          appearance: none;
          border: none;
          border-top: 1px solid var(--border-subtle);
          background: transparent;
          width: 100%;
          min-height: 41px;
          padding: 0 10px 0 11px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          cursor: pointer;
          font-family: inherit;
          color: var(--text-primary);
          font-size: 13.5px;
          font-weight: 500;
          text-align: left;
          transition: background 0.14s ease;
        }
        .nav-menu-row:first-child { border-top: none; }
        .nav-menu-row:hover { background: var(--surface-hover); }
        .nav-row-left { display: inline-flex; align-items: center; gap: 9px; color: var(--text-primary); }
        .nav-row-left svg { color: var(--text-secondary); flex-shrink: 0; }
        .nav-row-right { display: inline-flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
        .nav-page { display: none; flex-direction: column; gap: 14px; }
        .nav-page.active { display: flex; }
        .sub-card { border-radius: 10px; background: var(--surface-card); padding: 10px 11px; display: flex; flex-direction: column; gap: 9px; }
        .sub-card-title { font-size: 12px; font-weight: 600; color: var(--text-secondary); }
        .sel-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; color: var(--text-primary); }
        .skin-select.compact {
          height: 30px;
          padding: 0 8px;
          border-radius: 7px;
          border: 1px solid var(--border-control);
          background: var(--surface-elevated);
          color: var(--text-primary);
          font-family: inherit;
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          outline: none;
        }
        .skin-select.compact:focus { border-color: var(--accent-active); }
        .mini-pill-btn {
          appearance: none;
          border: 1px solid var(--border-control);
          background: var(--surface-elevated);
          color: var(--text-secondary);
          height: 24px;
          padding: 0 9px;
          border-radius: 6px;
          font-family: inherit;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .mini-pill-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
        .mini-pill-btn.primary { background: var(--accent-active); border-color: var(--accent-active); color: #ffffff; }
        .mini-pill-btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: #ffffff; }
        .mini-pill-btn:disabled { opacity: 0.55; cursor: default; }
        .asset-list { display: flex; flex-direction: column; gap: 6px; }
        .asset-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 8px;
          border-radius: 8px;
          background: var(--surface-elevated);
          border: 1px solid var(--border-subtle);
        }
        .asset-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
        .asset-meta strong { font-size: 12.5px; font-weight: 600; color: var(--text-primary); }
        .asset-meta span { font-size: 11px; color: var(--text-muted); }
        .asset-actions { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
        .custom-chip {
          font-size: 11px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 6px;
          background: var(--surface-card);
          border: 1px solid var(--border-control);
          color: var(--text-secondary);
        }
        .perf-toast {
          font-size: 11.5px;
          font-weight: 600;
          color: var(--accent-active);
          min-height: 0;
          max-height: 0;
          opacity: 0;
          overflow: hidden;
          transition: opacity 0.16s ease, max-height 0.16s ease;
        }
        .perf-toast.show { max-height: 22px; opacity: 1; }
        .telemetry-bar {
          border-radius: 8px;
          background: var(--surface-card);
          border: 1px solid var(--border-subtle);
          padding: 8px 10px;
          font-size: 11.5px;
          font-variant-numeric: tabular-nums;
          color: var(--text-secondary);
          text-align: center;
        }
        .state-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 5px; }
        .state-pill {
          appearance: none;
          border: 1px solid transparent;
          background: var(--surface-track);
          color: var(--text-secondary);
          height: 30px;
          padding: 0 6px;
          border-radius: 7px;
          font-family: inherit;
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
        }
        .state-pill:hover { background: var(--surface-hover); color: var(--text-primary); }
        .state-pill.active {
          background: var(--surface-elevated);
          border-color: var(--border-control);
          box-shadow: var(--shadow-pill);
          color: var(--text-primary);
          font-weight: 600;
        }
        .st-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }
        details.compact-disclosure { border-radius: 10px; background: var(--surface-card); overflow: hidden; }
        details.compact-disclosure > summary {
          list-style: none;
          height: 36px;
          padding: 0 11px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          cursor: pointer;
          color: var(--text-secondary);
          font-size: 12.5px;
          font-weight: 600;
        }
        details.compact-disclosure > summary::-webkit-details-marker { display: none; }
        details.compact-disclosure[open] > summary { color: var(--text-primary); }
        details.compact-disclosure .acc-chevron { display: inline-flex; transition: transform 0.16s ease; }
        details.compact-disclosure[open] .acc-chevron { transform: rotate(90deg); }
        .compact-disclosure-body {
          padding: 11px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          border-top: 1px solid var(--border-subtle);
        }
        .compact-slider-row { display: flex; flex-direction: column; gap: 6px; }
        .compact-reset-row { display: flex; justify-content: flex-end; }
        .help-list { gap: 0; padding: 4px 11px; }
        .help-item {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 10px;
          padding: 8px 0;
          border-top: 1px solid var(--border-subtle);
          font-size: 12.5px;
        }
        .help-item:first-child { border-top: none; }
        .help-item strong { color: var(--text-primary); font-weight: 600; }
        .help-item span { color: var(--text-secondary); text-align: right; }
        .panel-footer {
          flex: 0 0 auto;
          padding: 9px 12px;
          border-top: 1px solid var(--border-subtle);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
      </style>
    `;
    document.body.appendChild(panel);

    // Ghost-click / mobile double-tap capture shield (380ms right after opening Settings!)
    const blockGhostTap = (e) => {
      if (performance.now() - settingsOpenedAt < 380) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    document.addEventListener("click", blockGhostTap, true);
    document.addEventListener("pointerdown", blockGhostTap, true);

    const closeModal = () => {
      settingsOpen = false;
      api.hideContainer?.();
      wakeLoop(600);
    };
    document.getElementById("ac-close").addEventListener("click", closeModal);
    document.body.addEventListener("click", (e) => {
      if (e.target === document.body) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (!settingsOpen || e.key !== "Escape") return;
      if (activeSubpage) closeSubpage();
      else closeModal();
    });
    window.addEventListener("risupostback", (e) => {
      if (!settingsOpen) return;
      e.preventDefault();
      if (activeSubpage) closeSubpage();
      else closeModal();
    });

    document.getElementById("ac-back").addEventListener("click", closeSubpage);
    document.querySelectorAll("[data-nav]").forEach((row) =>
      row.addEventListener("click", () => {
        openSubpage(row.getAttribute("data-nav"), row.getAttribute("data-nav-title"));
      })
    );

    document.querySelectorAll("[data-ac-theme]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const next = btn.getAttribute("data-ac-theme");
        if (next !== "light" && next !== "dark") return;
        cfg.theme = next;
        applyPanelTheme();
        await applyFloatingTheme();
        syncSettingsUI();
        await saveSettings();
      })
    );

    let assetToastTimer = null;
    const showAssetFeedback = (msg) => {
      const el = document.getElementById("ac-asset-toast");
      if (!el) return;
      if (assetToastTimer) clearTimeout(assetToastTimer);
      el.textContent = msg;
      el.classList.add("show");
      assetToastTimer = setTimeout(() => {
        assetToastTimer = null;
        el.classList.remove("show");
      }, 2800);
    };

    const runCharacterDownload = async (cid) => {
      const meta = getCharMeta(cid);
      try {
        showAssetFeedback(`${meta?.label || cid} 다운로드 중…`);
        await downloadCharacterAssetPack(cid);
        sfx.unlock();
        const ok = await loadCharacter(cid);
        if (ok) {
          await saveSettings();
          showAssetFeedback(`${meta?.label || cid} 설치 및 적용 완료`);
        }
      } catch (err) {
        showAssetFeedback(`다운로드 실패: ${err?.message || err}`);
      }
    };

    const charSegClickEl = document.getElementById("ac-char-seg");
    if (charSegClickEl) {
      charSegClickEl.addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-ac-char]");
        if (!btn) return;
        const cid = btn.getAttribute("data-ac-char");
        if (!cid) return;
        if (!isCharInstalled(cid)) {
          await runCharacterDownload(cid);
          return;
        }
        if (cid === currentCharId && modelLoaded) return;
        sfx.unlock();
        await loadCharacter(cid);
        await saveSettings();
      });
    }

    const assetListEl = document.getElementById("ac-asset-list");
    if (assetListEl) {
      assetListEl.addEventListener("click", async (e) => {
        const dlBtn = e.target.closest("[data-ac-dl]");
        if (dlBtn) {
          await runCharacterDownload(dlBtn.getAttribute("data-ac-dl"));
          return;
        }
        const useBtn = e.target.closest("[data-ac-use]");
        if (useBtn) {
          const cid = useBtn.getAttribute("data-ac-use");
          if (cid && isCharInstalled(cid)) {
            sfx.unlock();
            await loadCharacter(cid);
            await saveSettings();
          }
          return;
        }
        const rmBtn = e.target.closest("[data-ac-rm]");
        if (rmBtn) {
          const cid = rmBtn.getAttribute("data-ac-rm");
          if (!cid) return;
          const wasActive = modelLoaded && currentCharId === cid;
          await deleteLocalAssetPack(cid);
          if (wasActive) {
            modelLoaded = false;
            try { engine._disposeAllCharacterResources(); } catch (_) {}
            const nextId = getInstalledCharIds()[0];
            if (nextId) {
              await loadCharacter(nextId);
              await saveSettings();
            } else {
              await syncSetupCardUI();
            }
          }
          syncSettingsUI();
          showAssetFeedback(`${getCharMeta(cid)?.label || cid} 삭제됨`);
        }
      });
    }

    const assetFileEl = document.getElementById("ac-asset-file");
    const assetImportBtn = document.getElementById("ac-asset-import");
    if (assetImportBtn && assetFileEl) {
      assetImportBtn.addEventListener("click", () => {
        assetFileEl.value = "";
        assetFileEl.click();
      });
      assetFileEl.addEventListener("change", async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const saved = await saveLocalAssetPack(parsed);
          sfx.unlock();
          await loadCharacter(saved.id);
          await saveSettings();
          showAssetFeedback(`${saved.label} 불러오기 완료`);
        } catch (err) {
          showAssetFeedback(`불러오기 실패: ${err?.message || err}`);
        }
      });
    }

    document.querySelectorAll("[data-ac-cam]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const cam = btn.getAttribute("data-ac-cam");
        if (!cam) return;
        cfg.camera = cam;
        engine.setCameraPreset(cam, true);
        await renderOnePreviewFrame();
        syncSettingsUI();
        await saveSettings();
      })
    );

    document.querySelectorAll("[data-ac-size]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-ac-size");
        const step = SIZE_STEPS.find((s) => s.key === key);
        if (!step) return;
        await applyScale(step.scale, { showBadge: true });
      })
    );

    document.querySelectorAll("[data-ac-idlemode]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const m = btn.getAttribute("data-ac-idlemode");
        if (!["burst", "off", "always"].includes(m)) return;
        cfg.idleMode = m;
        if (m === "always" && Number(cfg.idleFps) < 15) cfg.idleFps = 30;
        syncSettingsUI();
        await saveSettings();
      })
    );

    document.querySelectorAll("[data-ac-retreat]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const st = btn.getAttribute("data-ac-retreat");
        if (st !== "peek" && st !== "hide") return;
        cfg.retreatStyle = st;
        syncSettingsUI();
        await saveSettings();
      })
    );

    document.getElementById("ac-mute-btn").addEventListener("click", async () => {
      cfg.sfxEnabled = !cfg.sfxEnabled;
      if (cfg.sfxEnabled && Number(cfg.sfxVolume) <= 0.005) cfg.sfxVolume = 0.38;
      syncSfxMode();
      sfx.setVolume(cfg.sfxVolume);
      if (cfg.sfxEnabled) sfx.unlock();
      syncSettingsUI();
      await saveSettings();
    });

    const volEl = document.getElementById("ac-vol");
    volEl.addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      cfg.sfxVolume = v;
      if (v > 0.005 && !cfg.sfxEnabled) {
        cfg.sfxEnabled = true;
        syncSfxMode();
      }
      sfx.setVolume(v);
      syncSettingsUI();
    });
    volEl.addEventListener("change", () => saveSettings());

    const bindSwitch = (id, getVal, onToggle) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("click", async () => {
        await onToggle(!getVal());
        syncSettingsUI();
        await saveSettings();
      });
    };

    let skinToastTimer = null;
    const showSkinFeedback = (msg) => {
      const el = document.getElementById("ac-skin-toast");
      if (!el) return;
      if (skinToastTimer) clearTimeout(skinToastTimer);
      el.textContent = msg;
      el.classList.add("show");
      skinToastTimer = setTimeout(() => {
        skinToastTimer = null;
        el.classList.remove("show");
      }, 2400);
    };

    document.getElementById("ac-skin-seg").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-ac-var]");
      if (!btn) return;
      const vid = btn.getAttribute("data-ac-var");
      if (!vid || vid === engine.getVariant?.()) return;
      const res = await engine.setVariant(vid);
      if (res?.ok) {
        cfg.variants[currentCharId] = vid;
        await renderOnePreviewFrame();
        syncSettingsUI();
        await saveSettings();
      }
    });

    const skinFileEl = document.getElementById("ac-skin-file");
    document.getElementById("ac-skin-import").addEventListener("click", () => {
      skinFileEl.value = "";
      skinFileEl.click();
    });

    skinFileEl.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        let pack = null;
        if (file.name.toLowerCase().endsWith(".json") || file.type === "application/json") {
          const text = await file.text();
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || !parsed.layers || typeof parsed.layers !== "object") {
            throw new Error("올바른 스킨 JSON 형식이 아닙니다.");
          }
          pack = parsed;
        } else if (file.type === "image/webp" || file.type === "image/png" || /\.(webp|png)$/i.test(file.name)) {
          const buf = await file.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = "";
          for (let i = 0; i < bytes.length; i += 8192) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
          }
          const baseName = file.name.replace(/\.[^.]+$/, "").slice(0, 20) || "custom";
          pack = {
            format: "agent-companion-skin-v1",
            id: baseName.toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "custom",
            label: baseName,
            character: currentCharId,
            layers: {
              torso_base: {
                mime: file.type || (file.name.toLowerCase().endsWith(".png") ? "image/png" : "image/webp"),
                b64: btoa(bin),
              },
            },
          };
        } else {
          throw new Error(".json, .webp 또는 .png 파일만 지원합니다.");
        }

        const meta = await saveImportedSkinPack(pack);
        if (meta.character !== currentCharId && isCharInstalled(meta.character)) {
          cfg.variants[meta.character] = meta.id;
          await loadCharacter(meta.character);
        } else if (meta.character === currentCharId && modelLoaded) {
          await syncExternalVariantsToEngine(currentCharId);
          await engine.setVariant(meta.id, { forceReload: true });
          cfg.variants[currentCharId] = meta.id;
          await renderOnePreviewFrame();
        } else {
          cfg.variants[meta.character] = meta.id;
        }
        syncSettingsUI();
        await saveSettings();
        showSkinFeedback(`${meta.label} 적용됨`);
      } catch (err) {
        showSkinFeedback(`불러오기 실패: ${err?.message || err}`);
      }
    });

    document.getElementById("ac-skin-del").addEventListener("click", async () => {
      const vid = engine.getVariant?.();
      if (!vid || vid === "standard") return;
      await engine.setVariant("standard");
      await deleteImportedSkinPack(currentCharId, vid);
      await syncExternalVariantsToEngine(currentCharId);
      await renderOnePreviewFrame();
      syncSettingsUI();
      showSkinFeedback("스킨 삭제됨");
    });

    bindSwitch("ac-sw-alerts", () => cfg.sfxAlertsOnly, (v) => {
      cfg.sfxAlertsOnly = v;
      syncSfxMode();
    });
    bindSwitch("ac-sw-autohide", () => cfg.autoHideAfterReply, (v) => { cfg.autoHideAfterReply = v; });
    bindSwitch(
      "ac-sw-gaze",
      () => cfg.gazeFollow,
      (v) => {
        cfg.gazeFollow = v;
        if (!v && rig) rig.pointerActive = false;
      }
    );
    bindSwitch("ac-sw-chat", () => cfg.chatSync, (v) => { cfg.chatSync = v; });
    bindSwitch("ac-sw-lip", () => cfg.lipSync, (v) => { cfg.lipSync = v; });
    bindSwitch("ac-sw-bubbles", () => cfg.bubbles, (v) => { cfg.bubbles = v; });
    bindSwitch(
      "ac-sw-rim",
      () => cfg.rimEnabled,
      async (v) => {
        cfg.rimEnabled = v;
        applyEngineVisualSettings();
        if (v) await syncThemeRimColor();
        await renderOnePreviewFrame();
      }
    );
    bindSwitch(
      "ac-sw-sleep",
      () => cfg.autoSleep,
      (v) => {
        cfg.autoSleep = v;
        if (!v && rig && (rig.stateName === "drowsy" || rig.stateName === "sleeping")) {
          rig.wakeFromSleep({ startle: false, playSfx: false });
        }
      }
    );
    bindSwitch(
      "ac-sw-lossless",
      () => cfg.losslessFrame,
      async (v) => {
        cfg.losslessFrame = v;
        await renderOnePreviewFrame();
      }
    );

    document.getElementById("ac-footer-toggle").addEventListener("click", async () => {
      cfg.enabled = !cfg.enabled;
      await petEl.setStyle("display", cfg.enabled && modelLoaded && retreatStage !== "hide" ? "block" : "none");
      await syncEdgeTabUI();
      await syncSetupCardUI();
      syncSettingsUI();
      await saveSettings();
    });

    document.querySelectorAll("[data-ac-qset]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-ac-qset");
        const p = PERF_PRESETS[key];
        if (!p) return;
        cfg.idleMode = p.idleMode;
        cfg.resPreset = p.resPreset;
        cfg.activeFps = p.activeFps;
        cfg.idleFps = p.idleFps;
        cfg.losslessFrame = Boolean(p.losslessFrame);
        applyCanvasResolution();
        syncSettingsUI();
        showPerfFeedback(`${p.label} 적용됨`);
        await renderOnePreviewFrame();
        await saveSettings();
      })
    );

    const bindSel = (id, fn) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("change", async (e) => {
        await fn(e.target.value);
        syncSettingsUI();
        await saveSettings();
      });
    };
    bindSel("ac-res", async (v) => {
      cfg.resPreset = v;
      applyCanvasResolution();
      await renderOnePreviewFrame();
    });
    bindSel("ac-afps", (v) => { cfg.activeFps = parseInt(v, 10) || 60; });
    bindSel("ac-ifps", (v) => {
      cfg.idleFps = parseInt(v, 10) || 30;
      cfg.idleMode = "always";
    });
    bindSel("ac-tx", async (v) => {
      cfg.transferMode = v;
      await detectBgUrlSupport();
    });

    const bindSlider = (id, onInput) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("input", async (e) => {
        onInput(parseFloat(e.target.value));
        syncSettingsUI();
        await renderOnePreviewFrame();
      });
      el.addEventListener("change", () => saveSettings());
    };
    bindSlider("ac-phys", (v) => { cfg.physicsStrength = v; applyEngineVisualSettings(); });
    bindSlider("ac-glow", (v) => { cfg.eyeGlow = v; applyEngineVisualSettings(); });
    bindSlider("ac-peek-amt", (v) => { cfg.retreatPeekAmount = v; applyEngineVisualSettings(); });
    bindSlider("ac-rim-int", (v) => { cfg.rimIntensity = v; applyEngineVisualSettings(); });
    bindSlider("ac-smooth", (v) => { cfg.suitSmooth = v; applyEngineVisualSettings(); });
    bindSlider("ac-pattern", (v) => { cfg.suitPattern = v; applyEngineVisualSettings(); });

    document.getElementById("ac-reset-pos").addEventListener("click", async () => {
      await refreshViewport();
      retreatStage = "visible";
      pos = getDefaultPos();
      savedVisiblePos = { ...pos };
      cfg.posX = pos.x;
      cfg.posY = pos.y;
      lastTx = NaN;
      cachedPetRect = null;
      await syncEdgeTabUI();
      setCornerGripsVisible(true);
      await petEl.setStyle("display", cfg.enabled ? "block" : "none");
      engine.setRetreatPose("visible", retreatEdge, { immediate: true });
      await renderOnePreviewFrame();
      await saveSettings();
    });

    document.getElementById("ac-reset-vis").addEventListener("click", async () => {
      cfg.physicsStrength = 1.0;
      cfg.eyeGlow = 1.0;
      cfg.suitSmooth = 0.78;
      cfg.suitPattern = 0.65;
      applyEngineVisualSettings();
      syncSettingsUI();
      await renderOnePreviewFrame();
      await saveSettings();
    });

    document.getElementById("ac-test-peek").addEventListener("click", async () => {
      closeModal();
      if (retreatStage === "visible") await enterRetreat(cfg.retreatStyle);
      else await enterVisible({ hop: true });
    });

    document.getElementById("ac-test-lip").addEventListener("click", () => {
      sfx.unlock();
      closeModal();
      showBubble("립싱크 테스트 중입니다.", 3000, "responding");
      startLipSyncFromText("안녕하세요, 립싱크 테스트 중입니다. Hello world!");
    });

    document.querySelectorAll("[data-ac-state]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const st = btn.getAttribute("data-ac-state");
        if (!st || !rig) return;
        sfx.unlock();
        speechActive = false;
        rig.setState(st, { forceEffects: true });
        syncEdgeTabDot();
        syncSettingsUI();
        await renderOnePreviewFrame();
      })
    );

    uiBuilt = true;
    syncSettingsUI();
  }

  async function openSettingsPanel(initialPage = null) {
    settingsOpen = true;
    settingsOpenedAt = performance.now();
    clearIdleBurstTimer();
    clearAutoHideTimer();
    setSecondaryChromeVisible(false);
    await syncThemeRimColor();
    if (!uiBuilt) {
      buildSettingsUI();
    } else {
      syncSettingsUI();
    }
    if (initialPage === "appearance") {
      openSubpage("appearance", "캐릭터 · 화면");
    }
    settingsOpenedAt = performance.now();
    await api.showContainer?.("fullscreen");
    settingsOpenedAt = performance.now();
  }

  try {
    if (typeof api.registerSetting === "function") {
      const reg = await api.registerSetting("Agent Companion", () => openSettingsPanel(), SVG.gear, "html");
      if (reg && typeof reg.id === "string") registeredHooks.settingId = reg.id;
    }
  } catch (_) {}

  // ---------------------------------------------------------------------------
  // 11. Clean Unload & Initial Boot
  // ---------------------------------------------------------------------------
  try {
    if (typeof api.onUnload === "function") {
      await api.onUnload(async () => {
        unloaded = true;
        clearIdleBurstTimer();
        clearAutoHideTimer();
        cancelRestoreGlide();
        stopLoadingSpinnerWatch();
        if (wakeResolve) {
          const fn = wakeResolve;
          wakeResolve = null;
          fn();
        }
        clearTimeout(bubbleTimer);
        clearTimeout(sizeBadgeTimer);
        clearTimeout(doneReturnTimer);
        clearTimeout(workingEscalationTimer);
        clearTimeout(wheelSaveTimer);
        clearTimeout(perfNoticeTimer);
        clearTimeout(saveTimer);
        try {
          if (registeredHooks.settingId && typeof api.unregisterUIPart === "function") {
            await api.unregisterUIPart(registeredHooks.settingId);
          }
        } catch (_) {}
        try {
          if (registeredHooks.inputScript && typeof api.removeRisuScriptHandler === "function") {
            await api.removeRisuScriptHandler("input", registeredHooks.inputScript);
          }
          if (registeredHooks.outputScript && typeof api.removeRisuScriptHandler === "function") {
            await api.removeRisuScriptHandler("output", registeredHooks.outputScript);
          }
        } catch (_) {}
        try {
          if (registeredHooks.beforeReq && typeof api.removeRisuReplacer === "function") {
            await api.removeRisuReplacer("beforeRequest", registeredHooks.beforeReq);
          }
          if (registeredHooks.afterReq && typeof api.removeRisuReplacer === "function") {
            await api.removeRisuReplacer("afterRequest", registeredHooks.afterReq);
          }
        } catch (_) {}
        try {
          if (registeredHooks.ttsPre && typeof api.removeTTSPreprocessor === "function") {
            await api.removeTTSPreprocessor(registeredHooks.ttsPre);
          }
          if (registeredHooks.chatOutput && typeof api.removeRisuChatListener === "function") {
            await api.removeRisuChatListener("output", registeredHooks.chatOutput);
          }
        } catch (_) {}
        for (const item of listenerIds) {
          try {
            await item.el.removeEventListener(item.type, item.id);
          } catch (_) {}
        }
        try {
          engine._disposeAllCharacterResources();
          engine.vfx?.dispose?.();
        } catch (_) {}
        try {
          await petEl.remove();
        } catch (_) {}
        try {
          await edgeTabEl.remove();
        } catch (_) {}
        try {
          await setupCardEl.remove();
        } catch (_) {}
        try {
          await vpProbeEl.remove();
        } catch (_) {}
      });
    }
  } catch (_) {}

  await syncPetBoxSize();
  await petEl.setStyle("transform", `translate3d(${Math.round(pos.x)}px, ${Math.round(pos.y)}px, 0)`);
  await petEl.setStyle("display", "none");
  await detectBgUrlSupport();

  try {
    const bootCharId = isCharInstalled(cfg.character)
      ? cfg.character
      : getInstalledCharIds()[0] || null;
    if (bootCharId) {
      await loadCharacter(bootCharId);
    } else {
      await syncSetupCardUI();
    }
  } catch (err) {
    console.error("[agent_companion_live2d_lite] Failed to initialize Live2D character:", err);
    await syncSetupCardUI();
  }

  mainLoop();

})();
