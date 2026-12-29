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

export class WebGL2ParticleVFX {
  constructor(gl) {
    this.gl = gl;
    this.particles = [];
    this._pool = [];
    this._evictIdx = 0;
    this._auraOut = [0, 0];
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

    // Single contiguous per-instance buffer: [nonAdd | fluid | add] uploaded once per frame
    const maxTotalInstances = MAX_PARTICLES + MAX_FLUID_BLOBS + 24;
    this.instanceData = new Float32Array(maxTotalInstances * INSTANCE_FLOATS);
    this._addStaging = new Float32Array((MAX_PARTICLES + 16) * INSTANCE_FLOATS);
    this._fluidStaging = new Float32Array(MAX_FLUID_BLOBS * INSTANCE_FLOATS);
    this.instanceVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);

    const stride = INSTANCE_FLOATS * 4;
    this._instAttrs = [];
    const bindInst = (name, size, offsetFloats) => {
      const loc = gl.getAttribLocation(prog, name);
      if (loc < 0) return;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offsetFloats * 4);
      gl.vertexAttribDivisor(loc, 1);
      this._instAttrs.push([loc, size, offsetFloats]);
    };
    bindInst("aPos", 2, 0);
    bindInst("aSize", 2, 2);
    bindInst("aAngle", 1, 4);
    bindInst("aColor", 4, 5);
    bindInst("aShape", 1, 9);

    gl.bindVertexArray(null);

    // Unified 2D Metaball Fluid shaders (shares compiled VFX_VERT_SRC shader + `vao` & `instanceVbo`)
    const ffs = this._compile(gl.FRAGMENT_SHADER, FLUID_FIELD_FRAG_SRC);
    const fProg = gl.createProgram();
    gl.attachShader(fProg, vs);
    gl.attachShader(fProg, ffs);
    gl.linkProgram(fProg);
    if (!gl.getProgramParameter(fProg, gl.LINK_STATUS)) {
      throw new Error(`Fluid field program link error: ${gl.getProgramInfoLog(fProg)}`);
    }
    gl.deleteShader(vs);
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
    const bodyOff = this._getBodyOffset();
    const side = Math.random() < 0.5 ? -1 : 1;
    const x = this.config.workingDataCenterX + bodyOff.dx + side * rand(165, 430);
    const y = rand(120, 640) + bodyOff.dy;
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
    const bodyOff = this._getBodyOffset();
    const cx = (this.config.workingDataCenterX || 884) + bodyOff.dx;
    const ang = rand(0, Math.PI * 2);
    const rx = rand(210, 390);
    const ry = rand(95, 220);
    const x = cx + Math.cos(ang) * rx;
    const y = 320 + bodyOff.dy + Math.sin(ang) * ry;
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
    const addBuf = this._addStaging;
    const fluidBuf = this._fluidStaging;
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
    const stride = INSTANCE_FLOATS * 4;
    // Pack [nonAdd | fluid | add] contiguously and upload ONCE per frame (eliminates 3x offset-0 VBO stalls)
    let writeInst = nonAddCount;
    const fluidStart = writeInst;
    if (fluidCount > 0) {
      nonAddBuf.set(fluidBuf.subarray(0, fluidCount * INSTANCE_FLOATS), writeInst * INSTANCE_FLOATS);
      writeInst += fluidCount;
    }
    const addStart = writeInst;
    if (addCount > 0) {
      nonAddBuf.set(addBuf.subarray(0, addCount * INSTANCE_FLOATS), writeInst * INSTANCE_FLOATS);
      writeInst += addCount;
    }

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, nonAddBuf.subarray(0, writeInst * INSTANCE_FLOATS));

    const bindBase = (baseInst) => {
      const baseBytes = baseInst * stride;
      for (let i = 0; i < this._instAttrs.length; i++) {
        const a = this._instAttrs[i];
        gl.vertexAttribPointer(a[0], a[1], gl.FLOAT, false, stride, baseBytes + a[2] * 4);
      }
    };

    if (nonAddCount > 0) {
      gl.useProgram(this.program);
      gl.uniformMatrix3fv(this.uViewProj, false, viewProj);
      bindBase(0);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nonAddCount);
    }

    // Unified Cel-Shaded 2D Metaball Fluid Pass (lazy 1/4-res FBO -> crisp ink-outlined wet oil composite)
    if (fluidCount > 0 && this.fluidFieldProgram && this.fluidCompProgram && this._ensureFluidFbo()) {
      this._fluidIdleFrames = 0;
      const vpW = gl.drawingBufferWidth || gl.canvas?.width || 1;
      const vpH = gl.drawingBufferHeight || gl.canvas?.height || 1;

      gl.bindFramebuffer(gl.FRAMEBUFFER, this._fluidFbo);
      gl.viewport(0, 0, this._fluidW, this._fluidH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.fluidFieldProgram);
      gl.uniformMatrix3fv(this.uFluidViewProj, false, viewProj);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVbo);
      bindBase(fluidStart);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, fluidCount);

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
      bindBase(addStart);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, addCount);
    }

    gl.bindVertexArray(null);
  }
}
