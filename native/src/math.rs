//! Compact 3x3 column-major matrix utilities (matching GLSL/WGSL `mat3x3<f32>`),
//! 2nd-order spring-damper physics, smoothstep, and fast xorshift RNG.

pub type Mat3 = [f32; 9];

pub const MAT3_IDENTITY: Mat3 = [
    1.0, 0.0, 0.0,
    0.0, 1.0, 0.0,
    0.0, 0.0, 1.0,
];

#[inline]
pub fn mat3_mul(a: &Mat3, b: &Mat3) -> Mat3 {
    let mut out = [0.0f32; 9];
    for col in 0..3 {
        let o = col * 3;
        let b0 = b[o];
        let b1 = b[o + 1];
        let b2 = b[o + 2];
        out[o] = a[0] * b0 + a[3] * b1 + a[6] * b2;
        out[o + 1] = a[1] * b0 + a[4] * b1 + a[7] * b2;
        out[o + 2] = a[2] * b0 + a[5] * b1 + a[8] * b2;
    }
    out
}

#[inline]
pub fn mat3_invert(m: &Mat3) -> Mat3 {
    let (a00, a01, a02) = (m[0], m[1], m[2]);
    let (a10, a11, a12) = (m[3], m[4], m[5]);
    let (a20, a21, a22) = (m[6], m[7], m[8]);

    let b01 = a22 * a11 - a12 * a21;
    let b11 = -a22 * a10 + a12 * a20;
    let b21 = a21 * a10 - a11 * a20;

    let det = a00 * b01 + a01 * b11 + a02 * b21;
    if det.abs() < 1e-8 {
        return MAT3_IDENTITY;
    }
    let inv = 1.0 / det;
    [
        b01 * inv,
        (-a22 * a01 + a02 * a21) * inv,
        (a12 * a01 - a02 * a11) * inv,
        b11 * inv,
        (a22 * a00 - a02 * a20) * inv,
        (-a12 * a00 + a02 * a10) * inv,
        b21 * inv,
        (-a21 * a00 + a01 * a20) * inv,
        (a11 * a00 - a01 * a10) * inv,
    ]
}

#[inline]
pub fn mat3_local_pivot(px: f32, py: f32, tx: f32, ty: f32, rot: f32, sx: f32, sy: f32) -> Mat3 {
    let (s, c) = rot.sin_cos();
    let m00 = c * sx;
    let m01 = s * sx;
    let m10 = -s * sy;
    let m11 = c * sy;
    let ox = px + tx - (m00 * px + m10 * py);
    let oy = py + ty - (m01 * px + m11 * py);
    [m00, m01, 0.0, m10, m11, 0.0, ox, oy, 1.0]
}

/// Convert column-major Mat3 to WGSL std140 `mat3x3<f32>` (3 padded `vec4<f32>` columns = 48 bytes).
#[inline]
pub fn mat3_to_wgsl(m: &Mat3) -> [[f32; 4]; 3] {
    [
        [m[0], m[1], m[2], 0.0],
        [m[3], m[4], m[5], 0.0],
        [m[6], m[7], m[8], 0.0],
    ]
}

#[inline]
pub fn clamp(v: f32, lo: f32, hi: f32) -> f32 {
    v.max(lo).min(hi)
}

#[inline]
pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

#[inline]
pub fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let denom = edge1 - edge0;
    let t = if denom.abs() < 1e-8 {
        if x >= edge1 { 1.0 } else { 0.0 }
    } else {
        clamp((x - edge0) / denom, 0.0, 1.0)
    };
    t * t * (3.0 - 2.0 * t)
}

#[derive(Debug, Clone)]
pub struct Spring {
    pub k: f32,
    pub c: f32,
    pub m: f32,
    pub x: f32,
    pub v: f32,
}

impl Spring {
    pub fn new(stiffness: f32, damping: f32, mass: f32) -> Self {
        Self { k: stiffness, c: damping, m: mass, x: 0.0, v: 0.0 }
    }

    pub fn step(&mut self, target: f32, dt: f32, strength: f32) -> f32 {
        let safe_dt = dt.min(0.08).max(0.0);
        let sub_steps = ((safe_dt / 0.016).ceil() as u32).max(2);
        let h = safe_dt / (sub_steps as f32);
        let k = self.k * (0.4 + 0.6 * strength);
        let c = self.c * (0.55 + 0.45 * strength);

        for _ in 0..sub_steps {
            let f = -k * (self.x - target) - c * self.v;
            let a = f / self.m;
            self.v += a * h;
            self.x += self.v * h;
        }
        self.x
    }

    pub fn impulse(&mut self, dv: f32) {
        self.v += dv;
    }
}

/// Fast zero-dependency deterministic-friendly PRNG for particles, blink timing, and SFX noise.
#[derive(Debug, Clone)]
pub struct FastRng(u64);

impl FastRng {
    pub fn from_time() -> Self {
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15);
        Self(seed | 1)
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    #[inline]
    pub fn f32(&mut self) -> f32 {
        ((self.next_u64() >> 40) as f32) * (1.0 / ((1u64 << 24) as f32))
    }

    #[inline]
    pub fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + self.f32() * (hi - lo)
    }
}
