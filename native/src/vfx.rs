//! 2D instanced particle VFX simulation (1:1 port of `viewer/vfx.js`).
//! Supports smoke/steam puffs, jagged crackling arcs, 4-point star sparkles,
//! working holographic data bars, and tapered flying spark embers.

use crate::manifest::VfxConfig;
use crate::math::FastRng;
use bytemuck::{Pod, Zeroable};
use std::f32::consts::PI;

pub const MAX_PARTICLES: usize = 320;

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct VfxInstance {
    pub pos: [f32; 2],
    pub size: [f32; 2],
    pub angle: f32,
    pub shape: f32,
    pub color: [f32; 4],
}

#[derive(Debug, Clone)]
struct Particle {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    gravity: f32,
    drag: f32,
    size_x: f32,
    size_y: f32,
    grow: f32,
    angle: f32,
    spin: f32,
    orient_to_vel: bool,
    life: f32,
    max_life: f32,
    r: f32,
    g: f32,
    b: f32,
    a: f32,
    shape: f32,
    additive: bool,
    twinkle: f32,
}

#[derive(Default)]
struct EmitAccum {
    smoke: f32,
    mouth_smoke: f32,
    spark: f32,
    sparkle: f32,
    data: f32,
    sleep: f32,
    wait: f32,
}

pub struct VfxContext<'a> {
    pub state: &'a str,
    pub overheat_tier: u8,
    pub overheat_scale: f32,
    pub sleepy: f32,
    pub happiness: f32,
}

pub struct VfxSystem {
    particles: Vec<Particle>,
    config: VfxConfig,
    tier1_vents: Vec<[f32; 2]>,
    tier2_vents: Vec<[f32; 2]>,
    fault_vents: Vec<[f32; 2]>,
    accum: EmitAccum,
    rng: FastRng,
}

impl VfxSystem {
    pub fn new(config: VfxConfig) -> Self {
        let mut s = Self {
            particles: Vec::with_capacity(MAX_PARTICLES),
            config,
            tier1_vents: Vec::new(),
            tier2_vents: Vec::new(),
            fault_vents: Vec::new(),
            accum: EmitAccum::default(),
            rng: FastRng::from_time(),
        };
        s.rebuild_vent_caches();
        s
    }

    fn rebuild_vent_caches(&mut self) {
        self.tier1_vents.clear();
        self.tier1_vents.extend_from_slice(&self.config.head_crown_vents);
        self.tier1_vents.extend_from_slice(&self.config.neck_vents);

        self.tier2_vents.clear();
        self.tier2_vents.extend_from_slice(&self.config.head_crown_vents);
        self.tier2_vents.extend_from_slice(&self.config.neck_vents);
        self.tier2_vents.extend_from_slice(&self.config.serratus_vents);

        self.fault_vents.clear();
        self.fault_vents.extend_from_slice(&self.config.head_crown_vents);
        self.fault_vents.extend_from_slice(&self.config.shoulder_vents);
        self.fault_vents.extend_from_slice(&self.config.neck_vents);
        self.fault_vents.extend_from_slice(&self.config.serratus_vents);
        self.fault_vents.extend_from_slice(&self.config.hip_joint_vents);
    }

    fn rand_organic_aura(&mut self, cx: f32, cy: f32, rx: f32, ry: f32) -> [f32; 2] {
        let ang = self.rng.f32() * PI * 2.0;
        let r = self.rng.f32().powf(0.72) * (0.35 + 0.65 * self.rng.f32());
        [
            (cx + ang.cos() * rx * r).clamp(40.0, 1712.0),
            (cy + ang.sin() * ry * r).clamp(40.0, 2220.0),
        ]
    }

    fn spawn(&mut self, p: Particle) {
        if self.particles.len() >= MAX_PARTICLES {
            self.particles.remove(0);
        }
        self.particles.push(p);
    }

    pub fn burst_done_sparkles(&mut self, count: usize) {
        let [ax, ay, rx, ry] = self.config.done_aura;
        for _ in 0..count {
            let is_white = self.rng.f32() < 0.35;
            let col = if is_white { [0.94, 1.0, 0.96] } else { [0.20, 1.0, 0.54] };
            let [sx, sy] = self.rand_organic_aura(ax, ay, rx, ry);
            let sz = self.rng.range(30.0, 64.0);
            let p = Particle {
                x: sx,
                y: sy,
                vx: self.rng.range(-55.0, 55.0),
                vy: self.rng.range(-150.0, -45.0),
                gravity: 16.0,
                drag: 0.96,
                size_x: sz,
                size_y: sz,
                grow: 0.30,
                angle: self.rng.range(0.0, PI * 0.5),
                spin: self.rng.range(-1.3, 1.3),
                orient_to_vel: false,
                life: 0.0,
                max_life: self.rng.range(0.75, 1.55),
                r: col[0],
                g: col[1],
                b: col[2],
                a: self.rng.range(0.85, 1.0),
                shape: 2.0,
                additive: true,
                twinkle: self.rng.range(6.0, 12.0),
            };
            self.spawn(p);
        }
    }

    pub fn spawn_happy_sparkle(&mut self, cx: f32, cy: f32, count: usize) {
        for _ in 0..count {
            let warm_mint = self.rng.f32() < 0.5;
            let col = if warm_mint { [0.35, 1.0, 0.78] } else { [0.45, 0.94, 1.0] };
            let sz = self.rng.range(22.0, 42.0);
            let p = Particle {
                x: cx + self.rng.range(-180.0, 180.0),
                y: cy + self.rng.range(-70.0, 50.0),
                vx: self.rng.range(-28.0, 28.0),
                vy: self.rng.range(-110.0, -42.0),
                gravity: -8.0,
                drag: 0.97,
                size_x: sz,
                size_y: sz,
                grow: 0.22,
                angle: self.rng.range(0.0, PI * 0.5),
                spin: self.rng.range(-1.1, 1.1),
                orient_to_vel: false,
                life: 0.0,
                max_life: self.rng.range(0.75, 1.25),
                r: col[0],
                g: col[1],
                b: col[2],
                a: 0.94,
                shape: 2.0,
                additive: true,
                twinkle: 9.0,
            };
            self.spawn(p);
        }
    }

    pub fn burst_waiting_prompt(&mut self, count: usize) {
        let [cx, cy] = self.config.happy_sparkle_anchor;
        for _ in 0..count {
            let is_white = self.rng.f32() < 0.35;
            let col = if is_white { [1.0, 0.98, 0.88] } else { [1.0, 0.90, 0.42] };
            let sz = self.rng.range(20.0, 36.0);
            let p = Particle {
                x: cx + self.rng.range(-220.0, 220.0),
                y: cy + self.rng.range(-65.0, 95.0),
                vx: self.rng.range(-26.0, 26.0),
                vy: self.rng.range(-88.0, -32.0),
                gravity: -6.0,
                drag: 0.97,
                size_x: sz,
                size_y: sz,
                grow: 0.18,
                angle: self.rng.range(0.0, PI * 0.5),
                spin: self.rng.range(-1.0, 1.0),
                orient_to_vel: false,
                life: 0.0,
                max_life: self.rng.range(0.75, 1.35),
                r: col[0],
                g: col[1],
                b: col[2],
                a: 0.88,
                shape: 2.0,
                additive: true,
                twinkle: 7.5,
            };
            self.spawn(p);
        }
    }

    pub fn burst_error_fault(&mut self) {
        let vents = self.fault_vents.clone();
        if vents.is_empty() {
            return;
        }
        for i in 0..18 {
            let [vx0, vy0] = vents[i % vents.len()];
            self.spawn_spark(vx0, vy0, 3, 1.0);
        }
        for i in 0..8 {
            let [vx0, vy0] = vents[i % vents.len()];
            self.spawn_smoke(vx0, vy0, 3, 1.0);
        }
        let m0 = self.config.mouth_vents.first().copied().unwrap_or([876.0, 358.0]);
        self.spawn_mouth_smoke(m0[0], m0[1]);
    }

    fn spawn_smoke(&mut self, x: f32, y: f32, tier: u8, intensity_scale: f32) {
        let is_error = tier >= 3;
        let is_med = tier == 2;
        let vis = 0.55 + 0.45 * intensity_scale;
        let shade = if is_error {
            self.rng.range(0.11, 0.24)
        } else if is_med {
            self.rng.range(0.76, 0.90)
        } else {
            self.rng.range(0.84, 0.95)
        };
        let sz = (if is_error {
            self.rng.range(84.0, 140.0)
        } else if is_med {
            self.rng.range(64.0, 108.0)
        } else {
            self.rng.range(50.0, 84.0)
        }) * vis;
        let p = Particle {
            x: x + self.rng.range(-42.0, 42.0),
            y: y + self.rng.range(-18.0, 14.0),
            vx: self.rng.range(-34.0, 34.0),
            vy: if is_error {
                self.rng.range(-155.0, -88.0)
            } else if is_med {
                self.rng.range(-128.0, -72.0)
            } else {
                self.rng.range(-105.0, -58.0)
            },
            gravity: -20.0,
            drag: 0.985,
            size_x: sz,
            size_y: sz * self.rng.range(0.88, 1.15),
            grow: if is_error { 1.12 } else if is_med { 1.02 } else { 0.92 },
            angle: self.rng.range(0.0, PI * 2.0),
            spin: self.rng.range(-0.62, 0.62),
            orient_to_vel: false,
            life: 0.0,
            max_life: if is_error {
                self.rng.range(1.4, 2.3)
            } else if is_med {
                self.rng.range(1.15, 1.85)
            } else {
                self.rng.range(1.0, 1.55)
            },
            r: shade,
            g: shade * if is_error { 0.98 } else { 1.01 },
            b: shade * if is_error { 1.02 } else { 1.05 },
            a: (if is_error {
                self.rng.range(0.56, 0.76)
            } else if is_med {
                self.rng.range(0.40, 0.58)
            } else {
                self.rng.range(0.30, 0.44)
            }) * vis,
            shape: 0.0,
            additive: false,
            twinkle: 0.0,
        };
        self.spawn(p);
    }

    fn spawn_mouth_smoke(&mut self, x: f32, y: f32) {
        let shade = self.rng.range(0.10, 0.22);
        let sz = self.rng.range(34.0, 58.0);
        let p = Particle {
            x: x + self.rng.range(-36.0, 36.0),
            y: y + self.rng.range(-8.0, 10.0),
            vx: self.rng.range(-22.0, 22.0),
            vy: self.rng.range(-78.0, -42.0),
            gravity: -14.0,
            drag: 0.986,
            size_x: sz,
            size_y: sz * self.rng.range(0.85, 1.12),
            grow: 0.95,
            angle: self.rng.range(0.0, PI * 2.0),
            spin: self.rng.range(-0.5, 0.5),
            orient_to_vel: false,
            life: 0.0,
            max_life: self.rng.range(1.1, 1.8),
            r: shade,
            g: shade * 0.98,
            b: shade * 1.02,
            a: self.rng.range(0.20, 0.34),
            shape: 0.0,
            additive: false,
            twinkle: 0.0,
        };
        self.spawn(p);
    }

    fn spawn_spark(&mut self, x: f32, y: f32, tier: u8, intensity_scale: f32) {
        let is_error = tier >= 3;
        let vis = 0.55 + 0.45 * intensity_scale;
        let is_arc = self.rng.f32() < if is_error { 0.46 } else { 0.42 };
        let is_cyan = self.rng.f32() < if is_error { 0.36 } else { 0.48 };

        if is_arc {
            let ang = self.rng.range(-PI, PI);
            let len = (if is_error { self.rng.range(30.0, 58.0) } else { self.rng.range(20.0, 38.0) }) * vis;
            let thick = (if is_error { self.rng.range(14.0, 24.0) } else { self.rng.range(10.0, 18.0) }) * vis;
            let p = Particle {
                x: x + self.rng.range(-28.0, 28.0),
                y: y + self.rng.range(-18.0, 18.0),
                vx: ang.cos() * self.rng.range(12.0, 42.0),
                vy: ang.sin() * self.rng.range(12.0, 42.0) - 18.0,
                gravity: 0.0,
                drag: 0.92,
                size_x: len,
                size_y: thick,
                grow: 0.12,
                angle: ang,
                spin: self.rng.range(-1.5, 1.5),
                orient_to_vel: false,
                life: 0.0,
                max_life: if is_error { self.rng.range(0.08, 0.18) } else { self.rng.range(0.07, 0.14) },
                r: if is_cyan { 0.38 } else { 1.0 },
                g: if is_cyan { 0.90 } else { self.rng.range(0.54, 0.78) },
                b: if is_cyan { 1.0 } else { 0.16 },
                a: (if is_error { 0.96 } else { 0.85 }) * vis,
                shape: 1.0,
                additive: true,
                twinkle: 55.0,
            };
            self.spawn(p);
        } else {
            let ang = self.rng.range(-PI * 0.95, -PI * 0.05);
            let spd = if is_error { self.rng.range(260.0, 560.0) } else { self.rng.range(170.0, 340.0) };
            let p = Particle {
                x: x + self.rng.range(-26.0, 26.0),
                y: y + self.rng.range(-14.0, 14.0),
                vx: ang.cos() * spd,
                vy: ang.sin() * spd,
                gravity: 780.0,
                drag: 0.955,
                size_x: (if is_error { self.rng.range(13.0, 25.0) } else { self.rng.range(10.0, 18.0) }) * vis,
                size_y: (if is_error { self.rng.range(2.6, 4.4) } else { self.rng.range(2.2, 3.6) }) * vis,
                grow: -0.45,
                angle: ang,
                spin: 0.0,
                orient_to_vel: true,
                life: 0.0,
                max_life: if is_error { self.rng.range(0.22, 0.44) } else { self.rng.range(0.16, 0.34) },
                r: if is_cyan { 0.45 } else { 1.0 },
                g: if is_cyan { 0.94 } else { self.rng.range(0.46, 0.76) },
                b: if is_cyan { 1.0 } else { 0.14 },
                a: (if is_error { 0.98 } else { 0.86 }) * vis,
                shape: 4.0,
                additive: true,
                twinkle: 0.0,
            };
            self.spawn(p);
        }
    }

    fn spawn_working_data(&mut self) {
        let side = if self.rng.f32() < 0.5 { -1.0 } else { 1.0 };
        let x = self.config.working_data_center_x + side * self.rng.range(160.0, 420.0);
        let y = self.rng.range(120.0, 620.0);
        let is_gold = self.rng.f32() < 0.68;
        let horiz = self.rng.f32() < 0.72;
        let p = Particle {
            x,
            y,
            vx: self.rng.range(-16.0, 16.0),
            vy: self.rng.range(-78.0, -32.0),
            gravity: 0.0,
            drag: 0.99,
            size_x: if horiz { self.rng.range(32.0, 78.0) } else { self.rng.range(7.0, 11.0) },
            size_y: if horiz { self.rng.range(7.0, 11.5) } else { self.rng.range(24.0, 48.0) },
            grow: 0.08,
            angle: 0.0,
            spin: 0.0,
            orient_to_vel: false,
            life: 0.0,
            max_life: self.rng.range(0.85, 1.45),
            r: if is_gold { 1.0 } else { 0.35 },
            g: if is_gold { 0.72 } else { 0.95 },
            b: if is_gold { 0.22 } else { 1.0 },
            a: self.rng.range(0.64, 0.92),
            shape: 3.0,
            additive: true,
            twinkle: 0.0,
        };
        self.spawn(p);
    }

    pub fn update(&mut self, dt: f32, ctx: &VfxContext<'_>) {
        let safe_dt = dt.min(0.08).max(0.0);
        let eff_scale = if ctx.overheat_tier >= 3 {
            1.0
        } else {
            ctx.overheat_scale.clamp(0.25, 1.0)
        };

        if ctx.overheat_tier >= 1 {
            let base_rate = match ctx.overheat_tier {
                3.. => 12.2,
                2 => 6.0,
                _ => 3.6,
            };
            self.accum.smoke += safe_dt * base_rate * eff_scale;
            while self.accum.smoke >= 1.0 {
                self.accum.smoke -= 1.0;
                let v = match ctx.overheat_tier {
                    3.. => self.pick_vent(&self.fault_vents.clone()),
                    2 => self.pick_vent(&self.tier2_vents.clone()),
                    _ => self.pick_vent(&self.tier1_vents.clone()),
                };
                if let Some([vx, vy]) = v {
                    self.spawn_smoke(vx, vy, ctx.overheat_tier, eff_scale);
                }
            }
        } else {
            self.accum.smoke = 0.0;
        }

        if ctx.overheat_tier >= 3 {
            self.accum.mouth_smoke += safe_dt * 1.65;
            while self.accum.mouth_smoke >= 1.0 {
                self.accum.mouth_smoke -= 1.0;
                let mv = self.config.mouth_vents.clone();
                if let Some([vx, vy]) = self.pick_vent(&mv) {
                    self.spawn_mouth_smoke(vx, vy);
                }
            }
        } else {
            self.accum.mouth_smoke = 0.0;
        }

        if ctx.overheat_tier >= 2 {
            let base_rate = if ctx.overheat_tier >= 3 { 18.0 } else { 4.7 };
            self.accum.spark += safe_dt * base_rate * eff_scale;
            while self.accum.spark >= 1.0 {
                self.accum.spark -= 1.0;
                let vents = if ctx.overheat_tier >= 3 {
                    self.fault_vents.clone()
                } else {
                    self.tier2_vents.clone()
                };
                if let Some([vx, vy]) = self.pick_vent(&vents) {
                    self.spawn_spark(vx, vy, ctx.overheat_tier, eff_scale);
                    if ctx.overheat_tier == 2 && self.rng.f32() < 0.12 {
                        self.spawn_spark(vx, vy, ctx.overheat_tier, eff_scale);
                    }
                }
            }
        } else {
            self.accum.spark = 0.0;
        }

        if ctx.state == "working" {
            self.accum.data += safe_dt * 10.5;
            while self.accum.data >= 1.0 {
                self.accum.data -= 1.0;
                self.spawn_working_data();
            }
        }

        if ctx.state == "done" {
            self.accum.sparkle += safe_dt * 9.5;
            while self.accum.sparkle >= 1.0 {
                self.accum.sparkle -= 1.0;
                let is_white = self.rng.f32() < 0.35;
                let a = self.config.done_aura;
                let [sx, sy] = self.rand_organic_aura(a[0], a[1] + 20.0, a[2] + 20.0, a[3] + 20.0);
                let sz = self.rng.range(26.0, 56.0);
                let p = Particle {
                    x: sx,
                    y: sy,
                    vx: self.rng.range(-34.0, 34.0),
                    vy: self.rng.range(-95.0, -32.0),
                    gravity: 8.0,
                    drag: 0.97,
                    size_x: sz,
                    size_y: sz,
                    grow: 0.24,
                    angle: self.rng.range(0.0, PI * 0.5),
                    spin: self.rng.range(-1.1, 1.1),
                    orient_to_vel: false,
                    life: 0.0,
                    max_life: self.rng.range(0.75, 1.4),
                    r: if is_white { 0.94 } else { 0.20 },
                    g: 1.0,
                    b: if is_white { 0.96 } else { 0.54 },
                    a: self.rng.range(0.80, 1.0),
                    shape: 2.0,
                    additive: true,
                    twinkle: 9.0,
                };
                self.spawn(p);
            }
        } else if ctx.happiness >= 72.0 && ctx.state == "idle" && ctx.sleepy < 0.2 {
            self.accum.sparkle += safe_dt * 1.1;
            while self.accum.sparkle >= 1.0 {
                self.accum.sparkle -= 1.0;
                let [hx, hy] = self.config.happy_sparkle_anchor;
                self.spawn_happy_sparkle(hx, hy, 1);
            }
        }

        if ctx.state == "sleeping" || ctx.state == "drowsy" {
            let (rate, strength) = if ctx.state == "sleeping" { (1.35, 1.0) } else { (0.95, 0.72) };
            self.accum.sleep += safe_dt * rate;
            let rect = self.config.sleep_wisp_rect;
            while self.accum.sleep >= 1.0 {
                self.accum.sleep -= 1.0;
                let sz = self.rng.range(18.0, 32.0);
                let is_sleep = ctx.state == "sleeping";
                let p = Particle {
                    x: self.rng.range(rect[0], rect[1]),
                    y: self.rng.range(rect[2], rect[3]),
                    vx: self.rng.range(12.0, 28.0),
                    vy: self.rng.range(-56.0, -28.0),
                    gravity: -5.0,
                    drag: 0.99,
                    size_x: sz,
                    size_y: sz,
                    grow: 0.48,
                    angle: 0.0,
                    spin: 0.35,
                    orient_to_vel: false,
                    life: 0.0,
                    max_life: self.rng.range(1.7, 2.6),
                    r: if is_sleep { 0.46 } else { 0.56 },
                    g: if is_sleep { 0.74 } else { 0.86 },
                    b: 1.0,
                    a: (if is_sleep { 0.42 } else { 0.38 }) * strength,
                    shape: 0.0,
                    additive: true,
                    twinkle: 0.0,
                };
                self.spawn(p);
            }
        }

        if ctx.state == "waiting" {
            self.accum.wait += safe_dt * 2.2;
            while self.accum.wait >= 1.0 {
                self.accum.wait -= 1.0;
                self.burst_waiting_prompt(1);
            }
        }

        let mut i = self.particles.len();
        while i > 0 {
            i -= 1;
            let p = &mut self.particles[i];
            p.life += safe_dt;
            if p.life >= p.max_life {
                self.particles.swap_remove(i);
                continue;
            }
            p.vy += p.gravity * safe_dt;
            let damp = p.drag.powf(safe_dt * 60.0);
            p.vx *= damp;
            p.vy *= damp;
            p.x += p.vx * safe_dt;
            p.y += p.vy * safe_dt;
            if p.orient_to_vel {
                p.angle = p.vy.atan2(p.vx);
            } else {
                p.angle += p.spin * safe_dt;
            }
        }
    }

    fn pick_vent(&mut self, vents: &[[f32; 2]]) -> Option<[f32; 2]> {
        if vents.is_empty() {
            return None;
        }
        let idx = ((self.rng.next_u64() as usize) % vents.len()).min(vents.len() - 1);
        Some(vents[idx])
    }

    pub fn is_empty(&self) -> bool {
        self.particles.is_empty()
    }

    pub fn fill_instances(&self, additive: bool, out: &mut Vec<VfxInstance>) {
        out.clear();
        for p in &self.particles {
            if p.additive != additive {
                continue;
            }
            let t = p.life / p.max_life;
            let fade_in = (t / 0.16).min(1.0);
            let fade_out = 1.0 - (((t - 0.35) / 0.65).max(0.0)).powf(1.6);
            let twinkle = if p.twinkle > 0.0 {
                0.72 + 0.28 * (p.life * p.twinkle).sin()
            } else {
                1.0
            };
            let alpha = p.a * fade_in * fade_out * twinkle;
            if alpha <= 0.004 {
                continue;
            }
            let scale = (1.0 + p.grow * t).max(0.15);
            out.push(VfxInstance {
                pos: [p.x, p.y],
                size: [p.size_x * scale, p.size_y * scale],
                angle: p.angle,
                shape: p.shape,
                color: [p.r, p.g, p.b, alpha],
            });
            if out.len() >= MAX_PARTICLES {
                break;
            }
        }
    }
}
