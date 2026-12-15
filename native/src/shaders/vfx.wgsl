// 1:1 WGSL port of viewer/vfx.js 2D instanced particle shader
// Outputs premultiplied alpha so both standard smoke and additive sparks remain
// brightly visible over transparent DirectComposition desktop space.

struct VfxUniforms {
    view_proj: mat3x3<f32>,
};

@group(0) @binding(0) var<uniform> u: VfxUniforms;

struct VertIn {
    @location(0) corner: vec2<f32>,
    // Per-instance attributes
    @location(1) pos: vec2<f32>,
    @location(2) size: vec2<f32>,
    @location(3) angle: f32,
    @location(4) shape: f32,
    @location(5) color: vec4<f32>,
};

struct VertOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) local: vec2<f32>,
    @location(1) color: vec4<f32>,
    @location(2) shape: f32,
    @location(3) seed: f32,
};

@vertex
fn vs_main(in: VertIn) -> VertOut {
    let c = cos(in.angle);
    let s = sin(in.angle);
    let scaled = in.corner * in.size;
    let rot = vec2<f32>(scaled.x * c - scaled.y * s, scaled.x * s + scaled.y * c);
    let clip_pos = u.view_proj * vec3<f32>(in.pos + rot, 1.0);

    var out: VertOut;
    out.clip_pos = vec4<f32>(clip_pos.xy, 0.0, 1.0);
    out.local = in.corner;
    out.color = in.color;
    out.shape = in.shape;
    out.seed = fract(sin(in.pos.x * 0.071 + in.pos.y * 0.113 + in.angle * 9.37) * 43758.5453);
    return out;
}

fn hash1(n: f32) -> f32 {
    return fract(sin(n) * 43758.5453123);
}

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    let shape_id = floor(in.shape + 0.5);
    var alpha = 0.0;
    var rgb = in.color.rgb;

    if (shape_id < 0.5) {
        let r = length(in.local);
        if (r > 1.0) { discard; }
        let puff = smoothstep(1.0, 0.12, r);
        let lobe = 0.85 + 0.15 * sin(in.local.x * 4.5 + in.local.y * 3.2);
        alpha = puff * puff * lobe * in.color.a;
    } else if (shape_id < 1.5) {
        let u_pos = (in.local.x + 1.0) * 0.5;
        let segs = 4.0;
        let f = u_pos * segs;
        let idx = floor(f);
        let t = fract(f);
        let s0 = select((hash1(idx * 17.3 + in.seed * 91.7) * 2.0 - 1.0) * 0.62, 0.0, idx <= 0.5);
        let s1 = select((hash1((idx + 1.0) * 17.3 + in.seed * 91.7) * 2.0 - 1.0) * 0.62, 0.0, idx >= segs - 0.5);
        var bolt_y = mix(s0, s1, t);
        bolt_y += (hash1(floor(u_pos * 10.0) * 29.1 + in.seed * 53.3) - 0.5) * 0.14 * sin(u_pos * 3.14159);
        let dist = abs(in.local.y - bolt_y);
        let end_taper = smoothstep(0.0, 0.12, u_pos) * smoothstep(1.0, 0.88, u_pos);
        let halo = exp(-dist * 7.5) * end_taper;
        let core = exp(-dist * 24.0) * end_taper;
        alpha = clamp(halo * 0.62 + core * 1.1, 0.0, 1.0) * in.color.a;
        rgb = mix(rgb, vec3<f32>(1.0, 0.99, 0.95), clamp(core * 1.15, 0.0, 1.0));
    } else if (shape_id < 2.5) {
        let p = abs(in.local);
        let cross_h = exp(-p.y * 7.5) * smoothstep(1.0, 0.0, p.x);
        let cross_v = exp(-p.x * 7.5) * smoothstep(1.0, 0.0, p.y);
        let center = exp(-dot(p, p) * 14.0);
        let star = clamp(cross_h + cross_v + center * 0.9, 0.0, 1.0);
        if (star < 0.02) { discard; }
        alpha = star * in.color.a;
        rgb = mix(rgb, vec3<f32>(1.0), center * 0.75);
    } else if (shape_id < 3.5) {
        let p = abs(in.local);
        if (p.x > 0.95 || p.y > 0.85) { discard; }
        let edge_x = smoothstep(0.95, 0.72, p.x);
        let edge_y = smoothstep(0.85, 0.45, p.y);
        let scan = 0.78 + 0.22 * sin(in.local.x * 12.0);
        alpha = edge_x * edge_y * scan * in.color.a;
    } else {
        let tail = smoothstep(-1.0, 0.55, in.local.x) * smoothstep(1.0, 0.65, in.local.x);
        let half_thick = mix(0.18, 0.72, clamp((in.local.x + 1.0) * 0.5, 0.0, 1.0));
        let d_y = abs(in.local.y) / max(0.08, half_thick);
        let body = exp(-d_y * 3.6) * tail;
        let tip_d = in.local - vec2<f32>(0.55, 0.0);
        let hot_tip = exp(-dot(tip_d, tip_d) * 12.0);
        alpha = clamp(body + hot_tip * 0.8, 0.0, 1.0) * in.color.a;
        rgb = mix(rgb, vec3<f32>(1.0, 0.99, 0.92), clamp(hot_tip + body * 0.45, 0.0, 1.0));
    }

    if (alpha < 0.005) { discard; }
    return vec4<f32>(rgb * alpha, alpha);
}
