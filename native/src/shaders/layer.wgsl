// 1:1 WGSL port of viewer/engine.js character shader
// Supports 7 deform modes, inverse-matrix eye/eyelid clipping with tight-bbox u_mask_rect,
// non-destructive suit softening + hex micro-mesh, hip seam feathering, cheek blush,
// additive eye bloom, premultiplied DirectComposition output, and reserved rim_color hook.

struct LayerUniforms {
    world_mat: mat3x3<f32>,
    inv_mask_mat: mat3x3<f32>,
    view_proj: mat3x3<f32>,
    mask_rect: vec4<f32>,        // (mx0, my0, mw, mh)
    deform_params: vec4<f32>,
    soft_jiggle: vec4<f32>,
    soft_impulse: vec4<f32>,
    pattern_bounds: vec4<f32>,   // (minX, minY, maxX, maxY)
    blush_centers: vec4<f32>,    // (rX, rY, lX, lY)
    blush_rad_fade: vec4<f32>,   // (radX, radY, mouthFadeStartY, mouthFadeEndY)
    canvas_pivot: vec4<f32>,     // (canvasW, canvasH, pivotX, pivotY)
    texel_pelvis: vec4<f32>,     // (texelW, texelH, pelvisSoftX, pelvisSoftY)
    tint_intensity: vec4<f32>,   // (r, g, b, intensity)
    scalars_a: vec4<f32>,        // (opacity, blush, suitSmooth, suitPattern)
    scalars_b: vec4<f32>,        // (groinPatternScale, hipSeamFeather, maxMipLod, _pad)
    flags: vec4<u32>,            // (deformMode, useMask, isBloom, _pad)
    rim_color: vec4<f32>,        // Reserved Track 2 Ambient Screen-Edge Rim Lighting (rgb, strength)
};

@group(0) @binding(0) var<uniform> u: LayerUniforms;
@group(1) @binding(0) var u_tex: texture_2d<f32>;
@group(1) @binding(1) var u_samp: sampler;
@group(2) @binding(0) var u_mask_tex: texture_2d<f32>;
@group(2) @binding(1) var u_mask_samp: sampler;

struct VertIn {
    @location(0) local_pos: vec2<f32>,
    @location(1) tex_coord: vec2<f32>,
    @location(2) bbox_frac: vec2<f32>,
    @location(3) soft_weight: f32,
};

struct VertOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) tex_coord: vec2<f32>,
    @location(1) mask_coord: vec2<f32>,
    @location(2) local_pos: vec2<f32>,
};

fn compute_localized_poke(frac: vec2<f32>) -> vec2<f32> {
    let d = frac - u.soft_impulse.zw;
    let dist2 = dot(d, d);
    let falloff = exp(-dist2 * 16.0);
    return u.soft_impulse.xy * falloff;
}

fn apply_local_deform(pos: vec2<f32>, frac: vec2<f32>, soft_w: f32) -> vec2<f32> {
    let poke = compute_localized_poke(frac) * soft_w;
    let pivot_px = u.canvas_pivot.zw;
    let canvas_size = u.canvas_pivot.xy;
    let pelvis_soft = u.texel_pelvis.zw;
    let mode = u.flags.x;

    if (mode == 1u) {
        let breath = u.deform_params.x;
        let lean = u.deform_params.y;
        let chest_puff = u.deform_params.z;
        let upper_w = smoothstep(0.84, 0.14, frac.y);
        let mid_chest = sin(clamp((0.84 - frac.y) / 0.84, 0.0, 1.0) * 3.14159);
        let dx = (pos.x - pivot_px.x) * ((breath * 0.011 + chest_puff * 0.014) * mid_chest)
               + sin(lean) * (pivot_px.y - pos.y) * upper_w;
        let dy = -(breath * 9.0 + chest_puff * 10.0) * upper_w
               + (1.0 - cos(lean)) * (pivot_px.y - pos.y) * 0.35 * upper_w;

        let edge_safe_x = smoothstep(0.06, 0.18, frac.x) * smoothstep(0.94, 0.82, frac.x);
        let edge_safe_top = smoothstep(0.18, 0.30, frac.y);
        let chest_zone = smoothstep(0.62, 0.30, frac.y) * edge_safe_top * edge_safe_x;
        let abs_zone = smoothstep(0.38, 0.56, frac.y) * smoothstep(0.84, 0.66, frac.y) * edge_safe_x;
        let groin_x = smoothstep(0.24, 0.38, frac.x) * smoothstep(0.76, 0.62, frac.x);
        let groin_y = smoothstep(0.70, 0.83, frac.y) * smoothstep(1.00, 0.93, frac.y);
        let groin_zone = groin_x * groin_y;

        let top_down_guard = smoothstep(0.21, 0.35, frac.y);
        let chest_disp = vec2<f32>(
            u.soft_jiggle.x,
            min(u.soft_jiggle.y, 0.0) + max(u.soft_jiggle.y, 0.0) * top_down_guard
        );
        let guarded_poke = vec2<f32>(
            poke.x,
            min(poke.y, 0.0) + max(poke.y, 0.0) * mix(top_down_guard, 1.0, smoothstep(0.34, 0.44, frac.y))
        );

        let muscle_jiggle = (
            chest_disp * chest_zone +
            u.soft_jiggle.zw * abs_zone +
            pelvis_soft * groin_zone
        ) * soft_w;
        let poke_gate = max(smoothstep(0.88, 0.72, frac.y) * edge_safe_x * edge_safe_top, groin_zone);
        return pos + vec2<f32>(dx, dy) + muscle_jiggle + guarded_poke * poke_gate;
    }
    if (mode == 2u) {
        let bend = u.deform_params.x;
        let wave = u.deform_params.y;
        let rel = pos - pivot_px;
        let dist = clamp(length(rel) / 960.0, 0.0, 1.25);
        let bend_factor = dist * dist;
        let angle = bend * bend_factor + sin(wave - dist * 2.4) * u.deform_params.z * bend_factor;
        let c = cos(angle);
        let s = sin(angle);
        let rot_rel = vec2<f32>(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
        return pivot_px + rot_rel;
    }
    if (mode == 3u) {
        let lag = u.deform_params.x;
        let w = smoothstep(0.28, 1.0, frac.y);
        let w2 = w * w;
        let rel = pos - pivot_px;
        let a = lag * w2;
        let c = cos(a);
        let s = sin(a);
        let base_pos = pivot_px + vec2<f32>(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
        let bicep_zone = smoothstep(0.16, 0.28, frac.y) * smoothstep(0.62, 0.46, frac.y);
        let arm_soft = u.soft_jiggle.xy * bicep_zone * soft_w;
        return base_pos + arm_soft + poke * bicep_zone;
    }
    if (mode == 4u) {
        let sway_x = u.deform_params.x;
        let crouch_y = u.deform_params.y;
        let hip_w = smoothstep(0.92, 0.36, frac.y);
        let center_groin_col = smoothstep(0.30, 0.41, frac.x) * smoothstep(0.70, 0.59, frac.x)
                             * smoothstep(0.48, 0.36, frac.y);
        let not_center_groin = 1.0 - center_groin_col;
        let pelvis_zone = smoothstep(0.46, 0.24, frac.y) * smoothstep(0.06, 0.20, frac.y)
                        * smoothstep(0.24, 0.38, frac.x) * smoothstep(0.76, 0.62, frac.x);
        let thigh_zone = smoothstep(0.24, 0.38, frac.y) * smoothstep(0.62, 0.48, frac.y) * not_center_groin;
        let backing_pelvis = vec2<f32>(
            u.soft_jiggle.x * 0.80,
            min(u.soft_jiggle.y, 0.0) * 0.92 + max(u.soft_jiggle.y, 0.0) * 0.52
        );
        let leg_soft = (backing_pelvis * pelvis_zone + u.soft_jiggle.zw * thigh_zone) * soft_w;
        let poke_gate = smoothstep(0.64, 0.48, frac.y) * smoothstep(0.10, 0.22, frac.y) * not_center_groin;
        return pos + vec2<f32>(sway_x * hip_w, crouch_y * hip_w) + leg_soft + poke * poke_gate;
    }
    if (mode == 5u) {
        let open_v = u.deform_params.x;
        let max_drop = u.deform_params.y;
        let w = smoothstep(0.36, 0.90, frac.y);
        let narrow_x = -(pos.x - pivot_px.x) * (open_v * 0.035 * w);
        let drop_y = open_v * max_drop * w;
        return pos + vec2<f32>(narrow_x, drop_y);
    }
    if (mode == 6u) {
        let core_x = smoothstep(0.28, 0.40, frac.x) * smoothstep(0.72, 0.60, frac.x);
        let core_y = smoothstep(0.05, 0.24, frac.y) * smoothstep(0.86, 0.56, frac.y);
        let core_zone = core_x * core_y;

        let follow_y = smoothstep(0.58, 0.10, frac.y);
        let follow_x = smoothstep(0.18, 0.31, frac.x) * smoothstep(0.82, 0.69, frac.x);
        let upper_follow = follow_y * follow_x;

        let head_pivot = vec2<f32>(canvas_size.x * 0.5, canvas_size.y * 0.1648);
        let rel = pos - head_pivot;
        let a = u.deform_params.z * upper_follow;
        let c = cos(a);
        let s = sin(a);
        let rot_pos = head_pivot + vec2<f32>(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
        let head_bridge = (rot_pos - pos) + u.deform_params.xy * upper_follow;
        return pos + head_bridge + (u.soft_jiggle.xy * core_zone + poke * core_zone) * soft_w;
    }
    return pos;
}

@vertex
fn vs_main(in: VertIn) -> VertOut {
    let deformed = apply_local_deform(in.local_pos, in.bbox_frac, in.soft_weight);
    let world_pos = u.world_mat * vec3<f32>(deformed, 1.0);
    let clip_pos = u.view_proj * world_pos;

    let mask_local = u.inv_mask_mat * world_pos;
    let mask_coord = (mask_local.xy - u.mask_rect.xy) / max(u.mask_rect.zw, vec2<f32>(1.0));

    var out: VertOut;
    out.clip_pos = vec4<f32>(clip_pos.xy, 0.0, 1.0);
    out.tex_coord = in.tex_coord;
    out.mask_coord = mask_coord;
    out.local_pos = in.local_pos;
    return out;
}

fn muscle_tone_weight(c: vec3<f32>) -> f32 {
    let l = dot(c, vec3<f32>(0.299, 0.587, 0.114));
    let cool = c.b - c.r;
    let not_bright = 1.0 - smoothstep(0.34, 0.47, l);
    let not_steel = 1.0 - smoothstep(0.032, 0.056, cool);
    return not_bright * not_steel;
}

fn hex_weave_pattern(p: vec2<f32>, cell_px: f32, px_footprint: f32) -> f32 {
    let aa_fade = smoothstep(cell_px * 0.58, cell_px * 0.22, px_footprint);
    if (aa_fade <= 0.001) {
        return 0.0;
    }
    let q = p / cell_px;
    let s = vec2<f32>(1.0, 1.7320508);
    let a = (q - s * floor(q / s)) - s * 0.5;
    let q2 = q - s * 0.5;
    let b = (q2 - s * floor(q2 / s)) - s * 0.5;
    let gv = select(b, a, dot(a, a) < dot(b, b));
    let ag = abs(gv);
    let hex_dist = max(dot(ag, normalize(s)), ag.x);
    let edge_dist = 0.5 - hex_dist;

    let fw = max(0.038, (px_footprint / cell_px) * 1.15);
    let seam = 1.0 - smoothstep(0.028, 0.028 + fw, edge_dist);
    let bevel = smoothstep(0.11, 0.36, edge_dist) * 0.42;
    return (bevel - seam * 0.85) * aa_fade;
}

fn apply_torso_suit_finish(
    base_rgb: vec3<f32>,
    raw_tex: vec4<f32>,
    uv: vec2<f32>,
    local_pos: vec2<f32>,
    px_footprint: f32,
) -> vec3<f32> {
    let suit_smooth = u.scalars_a.z;
    let suit_pattern = u.scalars_a.w;
    let groin_scale = u.scalars_b.x;
    let max_lod = u.scalars_b.z;
    let texel_size = u.texel_pelvis.xy;

    let y_smooth = smoothstep(488.0, 540.0, local_pos.y) * smoothstep(1405.0, 1295.0, local_pos.y);
    let x_smooth = smoothstep(420.0, 495.0, local_pos.x) * smoothstep(1332.0, 1257.0, local_pos.x);
    let pat_x = smoothstep(u.pattern_bounds.x, u.pattern_bounds.x + 36.0, local_pos.x)
              * smoothstep(u.pattern_bounds.z, u.pattern_bounds.z - 36.0, local_pos.x);
    let pat_y = smoothstep(u.pattern_bounds.y, u.pattern_bounds.y + 36.0, local_pos.y)
              * smoothstep(u.pattern_bounds.w, u.pattern_bounds.w - 36.0, local_pos.y);
    let pat_bounds_mask = pat_x * pat_y;
    let zone_max = max(y_smooth * x_smooth * suit_smooth, pat_bounds_mask * suit_pattern);
    if (zone_max <= 0.002) {
        return base_rgb;
    }

    let self_muscle = muscle_tone_weight(raw_tex.rgb);
    if (self_muscle <= 0.01) {
        return base_rgb;
    }

    let tap_lod = clamp(log2(max(px_footprint, 1.0)), 0.0, max_lod);

    var guard_dirs = array<vec2<f32>, 4>(
        vec2<f32>(0.7071, 0.7071),
        vec2<f32>(-0.7071, 0.7071),
        vec2<f32>(0.7071, -0.7071),
        vec2<f32>(-0.7071, -0.7071),
    );
    var border_safe = 1.0;
    for (var i = 0; i < 4; i++) {
        let g_tap = textureSampleLevel(u_tex, u_samp, uv + guard_dirs[i] * 5.5 * texel_size, tap_lod);
        let g_ok = smoothstep(0.70, 0.95, g_tap.a) * smoothstep(0.25, 0.65, muscle_tone_weight(g_tap.rgb));
        border_safe = min(border_safe, mix(0.22, 1.0, g_ok));
    }

    var rgb = base_rgb;
    let smooth_mask = self_muscle * border_safe * y_smooth * x_smooth * suit_smooth;

    if (smooth_mask > 0.002) {
        var dirs_a = array<vec2<f32>, 8>(
            vec2<f32>(1.0, 0.0), vec2<f32>(-1.0, 0.0), vec2<f32>(0.0, 1.0), vec2<f32>(0.0, -1.0),
            vec2<f32>(0.7071, 0.7071), vec2<f32>(-0.7071, 0.7071), vec2<f32>(0.7071, -0.7071), vec2<f32>(-0.7071, -0.7071),
        );
        var dirs_b = array<vec2<f32>, 8>(
            vec2<f32>(0.9239, 0.3827), vec2<f32>(-0.9239, 0.3827), vec2<f32>(0.9239, -0.3827), vec2<f32>(-0.9239, -0.3827),
            vec2<f32>(0.3827, 0.9239), vec2<f32>(-0.3827, 0.9239), vec2<f32>(0.3827, -0.9239), vec2<f32>(-0.3827, -0.9239),
        );

        var sum_avg = vec3<f32>(0.0);
        var w_avg = 0.0;
        var sum_fill = vec3<f32>(0.0);
        var w_fill = 0.0;

        for (var i = 0; i < 8; i++) {
            let t1 = textureSampleLevel(u_tex, u_samp, uv + dirs_a[i] * 11.0 * texel_size, tap_lod);
            let m1 = smoothstep(0.65, 0.95, t1.a) * muscle_tone_weight(t1.rgb);
            let l1 = dot(t1.rgb, vec3<f32>(0.299, 0.587, 0.114));
            let f1 = m1 * smoothstep(0.07, 0.21, l1);
            sum_avg += t1.rgb * m1;
            w_avg += m1;
            sum_fill += t1.rgb * f1;
            w_fill += f1;

            let t2 = textureSampleLevel(u_tex, u_samp, uv + dirs_b[i] * 24.0 * texel_size, tap_lod);
            let m2 = smoothstep(0.65, 0.95, t2.a) * muscle_tone_weight(t2.rgb) * 0.85;
            let l2 = dot(t2.rgb, vec3<f32>(0.299, 0.587, 0.114));
            let f2 = m2 * smoothstep(0.07, 0.21, l2);
            sum_avg += t2.rgb * m2;
            w_avg += m2;
            sum_fill += t2.rgb * f2;
            w_fill += f2;
        }

        if (w_avg > 0.05) {
            let neigh_avg = sum_avg / w_avg;
            let neigh_fill = select(neigh_avg, sum_fill / w_fill, w_fill > 0.05);
            let fill_target = mix(neigh_avg, neigh_fill, 0.62);

            let cur_lum = dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
            let target_lum = dot(fill_target, vec3<f32>(0.299, 0.587, 0.114));

            let crevice_depth = clamp((target_lum - cur_lum) / max(target_lum, 0.08), 0.0, 1.0);
            let lift_amt = smoothstep(0.06, 0.62, crevice_depth) * 0.80 * smooth_mask;
            rgb = mix(rgb, fill_target, lift_amt);

            let post_lum = dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
            let spec_excess = clamp((post_lum - 0.245) / 0.17, 0.0, 1.0);
            let matte_cap = mix(neigh_avg, vec3<f32>(0.235, 0.240, 0.255), 0.45);
            rgb = mix(rgb, matte_cap, spec_excess * 0.56 * smooth_mask);

            let floor_gap = clamp((0.175 - post_lum) / 0.175, 0.0, 1.0);
            rgb = mix(rgb, max(rgb, vec3<f32>(0.165, 0.168, 0.178)), floor_gap * 0.42 * smooth_mask);
        }
    }

    var groin_mult = 1.0;
    if (groin_scale < 0.999) {
        let y_taper = clamp((local_pos.y - 1315.0) / 245.0, 0.0, 1.0);
        let half_w = mix(178.0, 102.0, y_taper);
        let dx_center = abs(local_pos.x - 876.0);
        let groin_x = 1.0 - smoothstep(half_w - 44.0, half_w + 18.0, dx_center);
        let groin_y = smoothstep(1290.0, 1365.0, local_pos.y) * smoothstep(1610.0, 1540.0, local_pos.y);
        groin_mult = mix(1.0, groin_scale, groin_x * groin_y);
    }

    let pat_mask = self_muscle * border_safe * pat_bounds_mask * suit_pattern * groin_mult;
    if (pat_mask > 0.002) {
        let hex = hex_weave_pattern(local_pos, 17.5, px_footprint);
        let weave_tint = select(vec3<f32>(0.92, 0.94, 0.98), vec3<f32>(0.95, 0.98, 1.05), hex >= 0.0);
        rgb = clamp(rgb + weave_tint * (hex * 0.025 * pat_mask), vec3<f32>(0.0), vec3<f32>(1.0));
    }

    return rgb;
}

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    // Evaluate screen-space footprint and main texture sample in uniform control flow
    let px_footprint = max(fwidth(in.local_pos.x), fwidth(in.local_pos.y));
    let tex = textureSample(u_tex, u_samp, in.tex_coord);
    if (tex.a < 0.004) {
        discard;
    }

    var mask_a = 1.0;
    if (u.flags.y == 1u) {
        if (in.mask_coord.x < 0.0 || in.mask_coord.x > 1.0 || in.mask_coord.y < 0.0 || in.mask_coord.y > 1.0) {
            discard;
        }
        let ma = textureSampleLevel(u_mask_tex, u_mask_samp, in.mask_coord, 0.0).a;
        mask_a = smoothstep(0.06, 0.28, ma);
        if (mask_a < 0.004) {
            discard;
        }
    }

    var rgb = tex.rgb * u.tint_intensity.rgb * u.tint_intensity.w;
    var alpha = tex.a * mask_a * u.scalars_a.x;
    let is_bloom = u.flags.z == 1u;

    if (u.scalars_b.y > 0.5 && !is_bloom) {
        let dx = abs(in.local_pos.x - 876.0);
        if (dx > 226.0 && in.local_pos.y > 1230.0) {
            let t = clamp((dx - 246.0) / 142.0, 0.0, 1.0);
            let cut_y = mix(1326.0, 1256.0, t);
            let hip_zone = smoothstep(230.0, 246.0, dx);
            let seam_fade = 1.0 - hip_zone * smoothstep(cut_y - 14.0, cut_y + 2.0, in.local_pos.y);
            alpha *= seam_fade;
            if (alpha < 0.004) {
                discard;
            }
        }
    }

    if ((u.scalars_a.z > 0.001 || u.scalars_a.w > 0.001) && !is_bloom) {
        rgb = apply_torso_suit_finish(rgb, tex, in.tex_coord, in.local_pos, px_footprint);
    }

    let blush = u.scalars_a.y;
    if (blush > 0.001 && !is_bloom) {
        let rad = max(u.blush_rad_fade.xy, vec2<f32>(1.0));
        let d_r = (in.local_pos - u.blush_centers.xy) / rad;
        let d_l = (in.local_pos - u.blush_centers.zw) / rad;
        let b_r = exp(-dot(d_r, d_r) * 1.45);
        let b_l = exp(-dot(d_l, d_l) * 1.45);
        let hatch = 0.87 + 0.13 * sin((in.local_pos.x * 0.52 + in.local_pos.y * 0.42) * 0.58);
        let cheek_field = clamp(b_r + b_l, 0.0, 1.0) * hatch;
        let lum = dot(tex.rgb, vec3<f32>(0.299, 0.587, 0.114));
        let plate_mask = smoothstep(0.16, 0.36, lum);
        let not_mouth = smoothstep(u.blush_rad_fade.z, u.blush_rad_fade.w, in.local_pos.y);
        let blush_amt = cheek_field * plate_mask * not_mouth * clamp(blush, 0.0, 1.0) * 0.50;
        rgb = mix(rgb, vec3<f32>(1.0, 0.32, 0.46), blush_amt);
    }

    // Track 2 reserved hook: ambient screen-edge rim lighting on metallic edges
    if (u.rim_color.w > 0.001 && !is_bloom) {
        let rim_edge = smoothstep(0.95, 0.30, tex.a) * (1.0 - muscle_tone_weight(tex.rgb));
        rgb = clamp(rgb + u.rim_color.rgb * (rim_edge * u.rim_color.w), vec3<f32>(0.0), vec3<f32>(1.0));
    }

    if (is_bloom) {
        let lum = max(tex.r, max(tex.g, tex.b));
        let bloom_mask = smoothstep(0.35, 0.85, lum);
        let out_a = alpha * bloom_mask;
        // Premultiplied additive contribution (pipeline uses One/One RGB, Zero/One A)
        return vec4<f32>((rgb * bloom_mask) * out_a, 0.0);
    }

    // Premultiplied alpha output for DirectComposition transparent surface
    return vec4<f32>(rgb * alpha, alpha);
}
