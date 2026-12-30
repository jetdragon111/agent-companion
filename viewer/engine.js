/**
 * engine.js — Zero-dependency WebGL2 2.5D deformable mesh, full-suit synthetic-muscle
 * soft-body physics, clipping-mask renderer, and 2D particle VFX host for Mecha-Shark.
 */

import { WebGL2ParticleVFX } from "./vfx.js";

const VERT_BODY = `
precision highp float;
precision highp int;

in vec2  aLocalPos;   // Pixel position in master canvas (0..W, 0..H)
in vec2  aTexCoord;   // Normalized UV in master canvas (0..1, 0..1)
in vec2  aBBoxFrac;   // Normalized (0..1, 0..1) inside layer's bounding box
in float aSoftWeight; // Baked 0..1 synthetic black-musculature softness weight
#ifdef ENABLE_DAMAGE
in float aInternalSoftWeight; // Baked 0..1 internal anatomy elasticity (0=rigid metal/cylinders, 1=black muscle/groin)
#endif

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
#ifdef ENABLE_DAMAGE
uniform int  uUseDamage;      // 1 when destruction damage mask is active on this layer
uniform sampler2D uDamageTex; // RGBA8: R=breach/internal depth, G=cracks, B=scorch, A=heat
uniform int  uHasInternalTex; // 1 when pixel-aligned rigid internal machinery texture is present
uniform vec4 uBreachUvRect;   // (minU, minV, maxU, maxV) padded UV AABB of breached pixels on this layer
#endif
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

vec2 applyLocalDeform(vec2 pos, vec2 frac, float softW) {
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
    return pos + vec2(dx, dy) + muscleJiggle + guardedPoke * pokeGate;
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
    // Keep shoulder socket (frac.y < 0.05) welded and metal wrist/hand (frac.y > 0.76) rigid;
    // intact grey pauldrons/gauntlets already have softW == 0, while exposed internal deltoid/bicep/forearm muscles flex cleanly.
    float muscleZone = smoothstep(0.05, 0.14, frac.y) * smoothstep(0.76, 0.64, frac.y);
    return basePos + (uSoftJiggle.xy * softW + poke) * muscleZone;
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
      return pos + (backingPelvis * pelvisZone + poke * pelvisZone) * softW;
    }

    float legStretchY = legExtendPx * (
      0.46 * smoothstep(0.32, 0.60, frac.y) +
      0.54 * smoothstep(0.65, 0.86, frac.y)
    );
    if (legMode >= 0.5) {
      float hipW = smoothstep(0.92, 0.24, frac.y);
      // Keep hip root (frac.y < 0.05) welded and metal ankle/foot (frac.y > 0.84) grounded;
      // intact outer thigh/shin armor already has softW == 0, while exposed internal thigh/calf muscles flex cleanly.
      float legMuscleZone = smoothstep(0.05, 0.14, frac.y) * smoothstep(0.84, 0.72, frac.y);
      return pos + vec2(swayX * hipW, crouchY * hipW + legStretchY) + (uSoftJiggle.zw * softW + poke) * legMuscleZone;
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
    return pos + vec2(swayX * hipW, crouchY * hipW + legStretchY) + legSoft + poke * pokeGate;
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

    return pos + headBridge + (uSoftJiggle.xy * coreZone + poke * coreZone) * softW;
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
  float effSoftW = aSoftWeight;
#ifdef ENABLE_DAMAGE
  // Blend exterior softness -> internal anatomy softness strictly on breached regions (gated by uBreachUvRect
  // and weight delta so intact areas and matching exterior/internal zones skip all 13 textureLod taps).
  // Handles BOTH stiffening exposed rigid hardware (1->0: core, fuel tank, cylinders, motors) AND
  // activating physics on black internal muscles revealed under shattered grey armor plates (0->1: arms/legs).
  if (
    uUseDamage == 1 &&
    uHasInternalTex == 1 &&
    abs(aInternalSoftWeight - aSoftWeight) > 0.004 &&
    aTexCoord.x >= uBreachUvRect.x && aTexCoord.x <= uBreachUvRect.z &&
    aTexCoord.y >= uBreachUvRect.y && aTexCoord.y <= uBreachUvRect.w
  ) {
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
    float breachMix = smoothstep(0.32, 0.50, m / 0.62);
    effSoftW = mix(aSoftWeight, aInternalSoftWeight, breachMix);
  }
#endif
  vec2 deformed = applyLocalDeform(aLocalPos, aBBoxFrac, effSoftW);
  vec3 worldPos = uWorldMat * vec3(deformed, 1.0);
  vec3 clipPos = uViewProj * worldPos;
  gl_Position = vec4(clipPos.xy, 0.0, 1.0);

  vTexCoord = aTexCoord;
  vLocalPos = aLocalPos;

  vec3 maskLocal = uInvMaskMat * worldPos;
  vMaskCoord = (maskLocal.xy - uMaskRect.xy) / max(uMaskRect.zw, vec2(1.0));
}
`;

const FRAG_BODY = `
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
#ifdef ENABLE_DAMAGE
uniform int   uUseDamage;         // 1 when destruction damage mask is active on this layer
uniform sampler2D uDamageTex;     // RGBA8: R=breach, G=cracks, B=scorch, A=live molten heat glow
uniform int   uHasInternalTex;    // 0=procedural fallback, 1=internal anatomy texture, 2=transparent plate cutout (reveals underlying layer)
uniform sampler2D uInternalTex;   // Optional pixel-aligned internal anatomy texture
#endif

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

#ifdef ENABLE_DAMAGE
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
    if (dentField > 0.14 && breach < 0.56 && fragLum > 0.08) {
      float notInk = smoothstep(0.08, 0.22, fragLum);
      vec2 dStep = uTexelSize * 6.0;
      float aL = textureLod(uTex, vTexCoord - vec2(dStep.x, 0.0), 0.0).a;
      float aR = textureLod(uTex, vTexCoord + vec2(dStep.x, 0.0), 0.0).a;
      float aU = textureLod(uTex, vTexCoord - vec2(0.0, dStep.y), 0.0).a;
      float aD = textureLod(uTex, vTexCoord + vec2(0.0, dStep.y), 0.0).a;
      float interiorSafe = smoothstep(0.88, 0.98, min(min(aL, aR), min(aU, aD)));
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
#endif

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
export function mat3Identity() {
  return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
}

export function mat3MultiplyInto(a, b, out) {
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

export function mat3InvertInto(m, out) {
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
export function mat3LocalPivotInto(px, py, tx, ty, rot, sx, sy, out) {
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

export class WebGL2RigEngine {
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

  _buildLayerProgram(withDamage) {
    const gl = this.gl;
    const prefix = withDamage ? "#version 300 es\n#define ENABLE_DAMAGE 1\n" : "#version 300 es\n";
    const vs = this._compileShader(gl.VERTEX_SHADER, prefix + VERT_BODY);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, prefix + FRAG_BODY);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    // Lock attribute locations across both Lean and Damage programs so VAOs bind seamlessly to either
    gl.bindAttribLocation(prog, 0, "aLocalPos");
    gl.bindAttribLocation(prog, 1, "aTexCoord");
    gl.bindAttribLocation(prog, 2, "aBBoxFrac");
    gl.bindAttribLocation(prog, 3, "aSoftWeight");
    if (withDamage) {
      gl.bindAttribLocation(prog, 4, "aInternalSoftWeight");
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    const uniforms = {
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
      useDamage: withDamage ? gl.getUniformLocation(prog, "uUseDamage") : null,
      damageTex: withDamage ? gl.getUniformLocation(prog, "uDamageTex") : null,
      hasInternalTex: withDamage ? gl.getUniformLocation(prog, "uHasInternalTex") : null,
      internalTex: withDamage ? gl.getUniformLocation(prog, "uInternalTex") : null,
      breachUvRect: withDamage ? gl.getUniformLocation(prog, "uBreachUvRect") : null,
    };
    return { program: prog, uniforms, hasDamage: withDamage, staticDirty: true };
  }

  _initProgram() {
    const gl = this.gl;
    this._leanBundle = this._buildLayerProgram(false);
    this._damageBundle = null;
    this._activeBundle = this._leanBundle;
    this.program = this._leanBundle.program;
    this.uniforms = this._leanBundle.uniforms;
    this.attribs = {
      localPos: 0,
      texCoord: 1,
      bboxFrac: 2,
      softWeight: 3,
      internalSoftWeight: 4,
    };
    this._staticUniformsDirty = true;
    this._bakeVao = gl.createVertexArray();
    this._bakeFbo = gl.createFramebuffer();
    this._initRimBakeProgram();
  }

  _ensureDamageProgram() {
    if (!this._damageBundle) {
      this._damageBundle = this._buildLayerProgram(true);
    }
    return this._damageBundle;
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
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mw, mh, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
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
        gl.activeTexture(gl.TEXTURE0);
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
    const w = Math.max(1, Math.round(layer.texWidth > 0 ? Math.min(layer.texWidth, tRect[2]) : tRect[2]));
    const h = Math.max(1, Math.round(layer.texHeight > 0 ? Math.min(layer.texHeight, tRect[3]) : tRect[3]));

    let outTex = this._bakedTorsoTex;
    let newlyAllocated = false;
    gl.activeTexture(gl.TEXTURE0);
    if (!outTex || this._bakedTorsoW !== w || this._bakedTorsoH !== h) {
      this._disposeBakedTorso();
      outTex = gl.createTexture();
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
    gl.bindTexture(gl.TEXTURE_2D, null);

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
      relFile.startsWith("skin://") ||
      relFile.startsWith("data:") ||
      relFile.startsWith("blob:");
    const url = isDirectUrl ? relFile : this.assetsBaseUrl + relFile;
    const desiredRect = this._computeDesiredCropRect(def);
    // `allowScaledCrop = true` maps 0.80x staged body/limb textures cleanly onto canonical `desiredRect`
    const decoded = await this._loadImageSource(url, desiredRect, prefetchedBlobPromise, true);
    try {
      const { source, texRect } = decoded;
      const texWidth = source.width || source.naturalWidth || Math.round(texRect[2]);
      const texHeight = source.height || source.naturalHeight || Math.round(texRect[3]);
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
        texWidth,
        texHeight,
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
      layer.texWidth = base.texWidth || 0;
      layer.texHeight = base.texHeight || 0;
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
      layer.texWidth = pa.texWidth || 0;
      layer.texHeight = pa.texHeight || 0;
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
      relFile.startsWith("skin://") ||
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
      this._clearMeshInternalSoftness(layer.basePoseAsset?.mesh || layer.mesh);
      if (layer.poseAssets && layer.poseAssets.size > 0) {
        for (const pa of layer.poseAssets.values()) {
          if (pa?.internalTexture) {
            gl.deleteTexture(pa.internalTexture);
          }
          if (pa) {
            pa.internalTexture = null;
            pa.internalSampleMap = null;
            this._clearMeshInternalSoftness(pa.mesh);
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
   * Free a single layer's internal anatomy textures after its severed debris finishes fading out.
   */
  releaseLayerInternal(layerId) {
    if (!layerId) return;
    const layer = this.layerMap.get(layerId);
    if (!layer) return;
    const gl = this.gl;
    this._layerInternalPromises.delete(layerId);
    if (layer.baseInternalTexture) {
      gl.deleteTexture(layer.baseInternalTexture);
      layer.baseInternalTexture = null;
    }
    layer.baseInternalSampleMap = null;
    layer.internalTexture = null;
    layer.internalSampleMap = null;
    layer.activeInternalFile = null;
    this._clearMeshInternalSoftness(layer.basePoseAsset?.mesh || layer.mesh);
    if (layer.poseAssets && layer.poseAssets.size > 0) {
      for (const [poseName, pa] of layer.poseAssets.entries()) {
        this._guardInternalPromises.delete(`${layerId}:${poseName}`);
        if (pa?.internalTexture) {
          gl.deleteTexture(pa.internalTexture);
          pa.internalTexture = null;
          pa.internalSampleMap = null;
        }
        this._clearMeshInternalSoftness(pa?.mesh);
      }
    }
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
          const needIntSoft = this._needsInternalSoftMap(layer.id);
          const intSampleMap = this._buildLayerSampleMap(decoded.source, decoded.texRect, needIntSoft);
          if (layer.baseInternalTexture) {
            this.gl.deleteTexture(layer.baseInternalTexture);
          }
          layer.baseInternalTexture = tex;
          layer.baseInternalSampleMap = intSampleMap;
          layer.activeInternalFile = targetFile;
          this._updateMeshInternalSoftness(layer.basePoseAsset?.mesh || layer.mesh, layer.id, intSampleMap);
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
              const decoded = await this._loadImageSource(url, desiredRect, null, true);
              try {
                if (reqId !== this._internalReqId || guardReqId !== this._guardReqId || !this.destruction?.enabled) {
                  return false;
                }
                const { source, texRect } = decoded;
                const texWidth = source.width || source.naturalWidth || Math.round(texRect[2]);
                const texHeight = source.height || source.naturalHeight || Math.round(texRect[3]);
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
                  texWidth,
                  texHeight,
                  bbox: poseDefProxy.bbox,
                  zOverride: typeof poseSpec.zOverride === "number" ? poseSpec.zOverride : 120,
                  internalTexture: oldPa?.internalTexture && !forceReload ? oldPa.internalTexture : null,
                  internalSampleMap: oldPa?.internalSampleMap && !forceReload ? oldPa.internalSampleMap : null,
                };
                if (newPa.internalTexture) {
                  this._updateMeshInternalSoftness(newPa.mesh, layer.id, newPa.internalSampleMap);
                }
                layer.poseAssets.set(poseName, newPa);
                if (layer.activePose === poseName) {
                  layer.texture = newPa.texture;
                  layer.rimMaskTex = newPa.rimMaskTex || null;
                  layer.hasMipmap = Boolean(newPa.hasMipmap);
                  layer.texRect = newPa.texRect;
                  layer.texWidth = newPa.texWidth || 0;
                  layer.texHeight = newPa.texHeight || 0;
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
          const needIntSoft = this._needsInternalSoftMap(layer.id);
          const sm = this._buildLayerSampleMap(piDecoded.source, piDecoded.texRect, needIntSoft);
          if (curPa.internalTexture) {
            this.gl.deleteTexture(curPa.internalTexture);
          }
          curPa.internalTexture = tex;
          curPa.internalSampleMap = sm;
          this._updateMeshInternalSoftness(curPa.mesh, layer.id, sm);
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
    const res = await fetch(manifestUrl);
    if (!res.ok) throw new Error(`Failed to fetch manifest: ${res.status}`);
    this.manifest = await res.json();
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
    if (this._leanBundle) this._leanBundle.staticDirty = true;
    if (this._damageBundle) this._damageBundle.staticDirty = true;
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
      if (!canPrefetchBlob || !relFile || relFile.startsWith("skin://")) return null;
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
        isCutoutPlate:
          def.id === "brow_l" || def.id === "brow_r" || def.id === "dorsal_fin" || Boolean(def.breachCutout),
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
        texWidth: asset.texWidth || 0,
        texHeight: asset.texHeight || 0,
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
          texWidth: asset.texWidth || 0,
          texHeight: asset.texHeight || 0,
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
      if (asset.mesh.intSoftVbo) gl.deleteBuffer(asset.mesh.intSoftVbo);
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
          texWidth: asset.texWidth || 0,
          texHeight: asset.texHeight || 0,
          mesh: asset.mesh,
          sampleMap: asset.sampleMap,
          bbox: layer.def.bbox,
        };
        if (layer.baseInternalTexture) {
          this._updateMeshInternalSoftness(asset.mesh, layer.id, layer.baseInternalSampleMap);
        }
        if (layer.activePose === "normal") {
          layer.texture = asset.texture;
          layer.rimMaskTex = asset.rimMaskTex || null;
          layer.hasMipmap = Boolean(asset.hasMipmap);
          layer.texRect = asset.texRect;
          layer.texWidth = asset.texWidth || 0;
          layer.texHeight = asset.texHeight || 0;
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
    if (url.startsWith("skin://") && this.customImageLoader) {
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
    gl.activeTexture(gl.TEXTURE0);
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

  _isOutsideSoftBounds(bounds, px, py, nx, ny) {
    if (!bounds) return false;
    if (typeof bounds.minNormY === "number" && ny <= bounds.minNormY) return true;
    if (typeof bounds.maxNormY === "number" && ny >= bounds.maxNormY) return true;
    if (typeof bounds.minNormX === "number" && nx < bounds.minNormX) return true;
    if (typeof bounds.maxNormX === "number" && nx > bounds.maxNormX) return true;
    if (typeof bounds.minPxX === "number" && px < bounds.minPxX) return true;
    if (typeof bounds.maxPxX === "number" && px > bounds.maxPxX) return true;
    return false;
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
      if (this._isOutsideSoftBounds(bounds, px, py, nx, ny)) return 0.0;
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
    const metalRadius = radius + 1; // +1 cell (~20px) detects adjacent metallic plates behind dark silhouette ink outlines
    let sumW = 0;
    let sumSoft = 0;
    let metalW = 0;
    let solidMusclePx = 0;

    for (let dy = -metalRadius; dy <= metalRadius; dy++) {
      const sy = cy + dy;
      if (sy < 0 || sy >= height) continue;
      const rowBase = sy * width;
      const inMainY = dy >= -radius && dy <= radius;
      for (let dx = -metalRadius; dx <= metalRadius; dx++) {
        const sx = cx + dx;
        if (sx < 0 || sx >= width) continue;
        const idx = (rowBase + sx) * 2;
        const a = data[idx];
        if (a < 36) continue;
        const w = a / 255.0;
        const sb = data[idx + 1];
        if (inMainY && dx >= -radius && dx <= radius) {
          sumSoft += (sb / 255.0) * w;
          sumW += w;
          if (a >= 200 && sb >= 140) solidMusclePx++;
        }
        // Reject dark antialiased silhouette ink outlines on rigid grey armor plates
        if (a >= 160 && sb <= 38) metalW += w;
      }
    }
    if (sumW <= 0.001) return 0.0;
    const avgSoft = sumSoft / sumW;
    const hasMuscleMass = smoothstepJS(4.0, 12.0, solidMusclePx);
    const noAdjacentMetal = 1.0 - smoothstepJS(0.18, 0.42, metalW / Math.max(sumW, 1.0));
    return avgSoft * hasMuscleMass * noAdjacentMetal;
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
    return {
      vao,
      vbo,
      ibo,
      intSoftVbo: null,
      count: indices.length,
      bbox: [x0, y0, x1, y1],
      cols,
      rows,
      vertCount: (rows + 1) * (cols + 1),
    };
  }

  _getInternalSoftRule(layerId) {
    if (!layerId) return null;
    return this.manifest?.rigConfig?.destruction?.internalSoftMuscle?.layers?.[layerId] || null;
  }

  _needsInternalSoftMap(layerId) {
    return this._getInternalSoftRule(layerId)?.mode === "colorMask";
  }

  /**
   * Evaluate 0..1 internal anatomy elasticity at canonical canvas pixel `(px, py)`:
   * - `mode: "elastic"` (e.g. `pelvis_base`): 1.0 (matches exterior soft-body motion)
   * - `elasticRegions` (e.g. `torso_base` groin): 1.0 inside region, 0.0 on rigid chest/abs core & fuel tank
   * - `mode: "colorMask"` (e.g. `arm_*`, `leg_*`): 1.0 on dark internal muscle fibers, 0.0 on bright/cool
   *   hydraulic cylinders, joint motors, and metal extremities (`softByte <= 38` excludes dark ink lines >= 51).
   */
  _sampleInternalMuscleSoftness(internalSampleMap, px, py, layerId = null) {
    const rule = this._getInternalSoftRule(layerId);
    if (!rule) return 0.0;
    if (rule.mode === "elastic") return 1.0;

    const nx = px / this.canvasWidth;
    const ny = py / this.canvasHeight;
    let regionWeight = 0.0;
    if (Array.isArray(rule.elasticRegions)) {
      for (let i = 0; i < rule.elasticRegions.length; i++) {
        const reg = rule.elasticRegions[i];
        if (!reg) continue;
        const fx = Math.max(0.005, Number(reg.fadeNormX) || 0.03);
        const fy = Math.max(0.005, Number(reg.fadeNormY) || 0.022);
        let w = 1.0;
        if (typeof reg.minNormX === "number") w *= smoothstepJS(reg.minNormX - fx, reg.minNormX + fx * 0.5, nx);
        if (typeof reg.maxNormX === "number") w *= smoothstepJS(reg.maxNormX + fx, reg.maxNormX - fx * 0.5, nx);
        if (typeof reg.minNormY === "number") w *= smoothstepJS(reg.minNormY - fy * 0.25, reg.minNormY + fy, ny);
        if (typeof reg.maxNormY === "number") w *= smoothstepJS(reg.maxNormY + fy * 0.25, reg.maxNormY - fy, ny);
        if (w > regionWeight) regionWeight = w;
      }
      if (regionWeight >= 0.999) return 1.0;
    }

    if (rule.mode !== "colorMask" || !internalSampleMap || internalSampleMap.channels !== 2) {
      return regionWeight;
    }

    const smCfg = this.manifest?.rigConfig?.softMuscle || {};
    const bounds = rule.bounds || smCfg.bounds?.[layerId];
    if (this._isOutsideSoftBounds(bounds, px, py, nx, ny)) return regionWeight;

    const { offsetX = 0, offsetY = 0, width, height, scale, data } = internalSampleMap;
    const cx = Math.round((px - offsetX) / scale);
    const cy = Math.round((py - offsetY) / scale);
    const radius = 4; // ~16px in canonical space
    let sumW = 0.0;
    let sumSoft = 0.0;
    let metalW = 0.0;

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
        const sb = data[idx + 1];
        sumSoft += (sb / 255.0) * w;
        // Bright/cool silver hardware (hydraulic cylinders, joint motors) has softByte <= 38,
        // while dark ink contour lines stay >= 51 (0.20 floor) so muscle fibers stay elastic.
        if (sb <= 38) metalW += w;
        sumW += w;
      }
    }

    if (sumW <= 0.001) return regionWeight;
    const avgSoft = sumSoft / sumW;
    const metalFrac = metalW / sumW;
    const colorSoft = avgSoft * (1.0 - smoothstepJS(0.14, 0.34, metalFrac));
    return Math.max(regionWeight, colorSoft);
  }

  _clearMeshInternalSoftness(mesh) {
    if (!mesh || !mesh.intSoftVbo) return;
    const gl = this.gl;
    if (mesh.vao) {
      gl.bindVertexArray(mesh.vao);
      gl.disableVertexAttribArray(this.attribs.internalSoftWeight);
      gl.bindVertexArray(null);
    }
    gl.deleteBuffer(mesh.intSoftVbo);
    mesh.intSoftVbo = null;
  }

  _updateMeshInternalSoftness(mesh, layerId, internalSampleMap) {
    if (!mesh || !mesh.vao || !mesh.bbox || !mesh.cols || !mesh.rows) return;
    const rule = this._getInternalSoftRule(layerId);
    if (!rule) {
      this._clearMeshInternalSoftness(mesh);
      return;
    }
    const [x0, y0, x1, y1] = mesh.bbox;
    const cols = mesh.cols;
    const rows = mesh.rows;
    const weights = new Float32Array(mesh.vertCount || (rows + 1) * (cols + 1));
    let maxVal = 0.0;
    let wi = 0;
    for (let r = 0; r <= rows; r++) {
      const py = y0 + (y1 - y0) * (r / rows);
      for (let c = 0; c <= cols; c++) {
        const px = x0 + (x1 - x0) * (c / cols);
        const w = this._sampleInternalMuscleSoftness(internalSampleMap, px, py, layerId);
        weights[wi++] = w;
        if (w > maxVal) maxVal = w;
      }
    }
    if (maxVal <= 0.001) {
      this._clearMeshInternalSoftness(mesh);
      return;
    }
    const gl = this.gl;
    gl.bindVertexArray(mesh.vao);
    if (!mesh.intSoftVbo) {
      mesh.intSoftVbo = gl.createBuffer();
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.intSoftVbo);
    gl.bufferData(gl.ARRAY_BUFFER, weights, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(this.attribs.internalSoftWeight);
    gl.vertexAttribPointer(this.attribs.internalSoftWeight, 1, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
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
      (material === "muscle" || material === "armor") &&
      this.destruction?.enabled &&
      typeof this.destruction._sampleBreachAt === "function"
    ) {
      // Exposed internal anatomy overrides exterior material symmetrically:
      // rigid hardware (core, fuel tank, hydraulic cylinders, motors) responds as "armor",
      // while exposed internal black muscles (even under shattered grey armor plates) & groin respond as "muscle".
      const breachAtHit = this.destruction._sampleBreachAt(hitLayer.id, localX, localY);
      if (breachAtHit >= 0.34) {
        const intSoft =
          hitLayer.internalTexture || hitLayer.internalSampleMap
            ? this._sampleInternalMuscleSoftness(hitLayer.internalSampleMap, localX, localY, hitLayer.id)
            : 0.0;
        material = this.features.softMuscle && intSoft >= muscleThreshold ? "muscle" : "armor";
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
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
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
        if (u.useDamage && state.lastUseDamage !== 0) { gl.uniform1i(u.useDamage, 0); state.lastUseDamage = 0; }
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

    const destructionOn = Boolean(this.destruction?.enabled);
    const activeBundle = destructionOn ? this._ensureDamageProgram() : this._leanBundle;
    this._activeBundle = activeBundle;
    this.program = activeBundle.program;
    this.uniforms = activeBundle.uniforms;

    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);

    if (this._staticUniformsDirty || activeBundle.staticDirty) {
      if (this._staticUniformsDirty) {
        this._staticUniformsDirty = false;
        if (this._leanBundle) this._leanBundle.staticDirty = true;
        if (this._damageBundle) this._damageBundle.staticDirty = true;
      }
      activeBundle.staticDirty = false;
      const su = this.uniforms;
      gl.uniform2f(su.headPivotPx, this.headPivotPx[0], this.headPivotPx[1]);
      gl.uniform2f(su.tailAxis, this.tailAxis[0], this.tailAxis[1]);
      gl.uniform1f(su.tailSegLen, this.tailSegLen);
      gl.uniform4f(
        su.tailBellyBulge,
        this.tailBellyBulge[0],
        this.tailBellyBulge[1],
        this.tailBellyBulge[2],
        this.tailBellyBulge[3]
      );
      gl.uniform4f(
        su.torsoZones,
        this.torsoZones[0],
        this.torsoZones[1],
        this.torsoZones[2],
        this.torsoZones[3]
      );
      gl.uniform2f(su.blushCenterR, this.blushCfg.rightCenter[0], this.blushCfg.rightCenter[1]);
      gl.uniform2f(su.blushCenterL, this.blushCfg.leftCenter[0], this.blushCfg.leftCenter[1]);
      gl.uniform2f(su.blushRadius, this.blushCfg.radius[0], this.blushCfg.radius[1]);
      gl.uniform2f(su.blushMouthFadeY, this.blushCfg.mouthFadeY[0], this.blushCfg.mouthFadeY[1]);
      gl.uniform1i(su.tex, 0);
      gl.uniform1i(su.maskTex, 1);
      gl.uniform1i(su.rimMaskTex, 2);
      if (su.damageTex) gl.uniform1i(su.damageTex, 3);
      if (su.internalTex) gl.uniform1i(su.internalTex, 4);
      if (su.useDamage) gl.uniform1i(su.useDamage, 0);
      if (su.hasInternalTex) gl.uniform1i(su.hasInternalTex, 0);
      if (su.breachUvRect) gl.uniform4f(su.breachUvRect, 0.0, 0.0, 1.0, 1.0);
      gl.uniform1f(su.cableRootFade, 0.0);
      gl.uniformMatrix3fv(su.invMaskMat, false, this._identityMat);
      gl.uniform4f(su.maskRect, 0, 0, this.canvasWidth, this.canvasHeight);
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

      // Bind damage slot TEXTURE3 only when Destruction Mode is active and this layer actually has a damage texture
      if (destructionOn && u.useDamage) {
        const dmgTex = this.destruction.getLayerDamageTexture(layer.id);
        if (dmgTex) {
          gl.activeTexture(gl.TEXTURE3);
          gl.bindTexture(gl.TEXTURE_2D, dmgTex);
          if (rState.lastUseDamage !== 1) {
            gl.uniform1i(u.useDamage, 1);
            rState.lastUseDamage = 1;
          }
          const internalMode = layer.internalTexture ? 1 : layer.isCutoutPlate ? 2 : 0;
          if (internalMode === 1) {
            gl.activeTexture(gl.TEXTURE4);
            gl.bindTexture(gl.TEXTURE_2D, layer.internalTexture);
            if (u.breachUvRect) {
              const br = this.destruction.getLayerBreachUvRect?.(layer.id);
              if (br) gl.uniform4f(u.breachUvRect, br[0], br[1], br[2], br[3]);
              else gl.uniform4f(u.breachUvRect, 0.0, 0.0, 1.0, 1.0);
            }
          }
          if (rState.lastHasInternal !== internalMode) {
            gl.uniform1i(u.hasInternalTex, internalMode);
            rState.lastHasInternal = internalMode;
          }
        } else if (rState.lastUseDamage !== 0) {
          gl.uniform1i(u.useDamage, 0);
          rState.lastUseDamage = 0;
        }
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
        if (u.useDamage && rState.lastUseDamage !== 0) {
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

          if (u.useDamage) {
            const dmgTex = this.destruction.getLayerDamageTexture(layer.id);
            if (dmgTex) {
              gl.activeTexture(gl.TEXTURE3);
              gl.bindTexture(gl.TEXTURE_2D, dmgTex);
              if (rState.lastUseDamage !== 1) {
                gl.uniform1i(u.useDamage, 1);
                rState.lastUseDamage = 1;
              }
              const internalMode = layer.internalTexture ? 1 : layer.isCutoutPlate ? 2 : 0;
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
