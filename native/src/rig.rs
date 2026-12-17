//! Procedural animation, 2.5D head parallax, anti-side-eye gaze/blink, jaw speech cadence,
//! 9-state expressions, full-suit black-musculature soft-body physics, time-based rest/overheat
//! tiers, and hidden `overload` / `happiness` meters (1:1 port of `viewer/rig.js`).

use crate::manifest::{Manifest, StateSpec};
use crate::math::{clamp, lerp, smoothstep, FastRng, Spring};
use crate::vfx::{VfxContext, VfxSystem};
use std::collections::HashMap;
use std::f32::consts::PI;

/// Reserved Track 2 (Section 4-2) WASAPI Loopback audio-reactive input hook.
#[derive(Debug, Clone, Copy, Default)]
pub struct AudioReactiveInput {
    pub low_energy: f32,
    pub mid_energy: f32,
    pub high_energy: f32,
    pub is_speech: bool,
}

#[derive(Debug, Clone)]
pub struct LayerPose {
    pub tx: f32,
    pub ty: f32,
    pub rot: f32,
    pub sx: f32,
    pub sy: f32,
    pub opacity: f32,
    pub tint: [f32; 3],
    pub intensity: f32,
    pub bloom: f32,
    pub blush: f32,
    pub deform_params: [f32; 4],
    pub soft_jiggle: [f32; 4],
    pub pelvis_soft: [f32; 2],
    pub soft_impulse: [f32; 4],
}

impl Default for LayerPose {
    fn default() -> Self {
        Self {
            tx: 0.0,
            ty: 0.0,
            rot: 0.0,
            sx: 1.0,
            sy: 1.0,
            opacity: 1.0,
            tint: [1.0, 1.0, 1.0],
            intensity: 1.0,
            bloom: 0.0,
            blush: 0.0,
            deform_params: [0.0; 4],
            soft_jiggle: [0.0; 4],
            pelvis_soft: [0.0; 2],
            soft_impulse: [0.0, 0.0, 0.5, 0.5],
        }
    }
}

#[derive(Debug, Clone)]
pub struct HitResult {
    pub zone: String,
    pub layer_id: String,
    pub material: String,
    pub x: f32,
    pub y: f32,
    pub norm_x: f32,
    pub norm_y: f32,
    pub frac_x: f32,
    pub frac_y: f32,
}

#[derive(Debug, Clone)]
pub struct SfxCue {
    pub event: &'static str,
    pub happiness: f32,
    pub is_rub: bool,
}

#[derive(Debug, Clone)]
pub struct RigOverrides {
    pub gaze_x: Option<f32>,
    pub gaze_y: Option<f32>,
    pub blink: Option<f32>,
    pub jaw: Option<f32>,
    pub brow: Option<f32>,
    pub head_tilt: Option<f32>,
    pub physics_strength: f32,
    pub eye_glow: f32,
}

impl Default for RigOverrides {
    fn default() -> Self {
        Self {
            gaze_x: None,
            gaze_y: None,
            blink: None,
            jaw: None,
            brow: None,
            head_tilt: None,
            physics_strength: 1.0,
            eye_glow: 1.0,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct ReactionOverlay {
    timer: f32,
    duration: f32,
    brow_delta: f32,
    brow_asym: f32,
    squint_delta: f32,
    gaze_x: f32,
    gaze_y: f32,
    jaw_bump: f32,
}

struct PokeSpring {
    sx: Spring,
    sy: Spring,
    frac_x: f32,
    frac_y: f32,
}

fn zone_effect(key: &str) -> Option<(f32, f32)> {
    match key {
        "head_pat" => Some((-4.5, 6.5)),
        "fin_pat" => Some((-3.2, 4.8)),
        "head" => Some((0.8, 2.0)),
        "dorsal_fin" => Some((1.8, -0.6)),
        "neck" => Some((2.6, -1.0)),
        "chest" => Some((1.4, 0.8)),
        "abs" => Some((1.8, 0.0)),
        "arm_left" | "arm_right" => Some((0.8, 0.8)),
        "hand_left" | "hand_right" => Some((0.3, 1.2)),
        "pelvis" => Some((5.5, -5.0)),
        "thighs" => Some((3.4, -2.6)),
        "feet" => Some((0.4, -0.3)),
        "tail" => Some((3.2, -1.8)),
        _ => None,
    }
}

fn default_zone_center(zone: &str) -> [f32; 2] {
    match zone {
        "neck" => [0.50, 0.21],
        "chest" => [0.50, 0.31],
        "abs" => [0.50, 0.47],
        "pelvis" => [0.50, 0.62],
        "thighs" => [0.50, 0.69],
        "arm_left" => [0.78, 0.37],
        "arm_right" => [0.22, 0.37],
        _ => [0.50, 0.45],
    }
}

fn eval_torso_deform(
    px: f32,
    py: f32,
    torso_bbox: [f32; 4],
    torso_pivot: [f32; 2],
    canvas_h: f32,
    breath: f32,
    lean: f32,
    chest_puff: f32,
) -> [f32; 2] {
    let pad = 16.0;
    let y0 = (torso_bbox[1] - pad).max(0.0);
    let y1 = (torso_bbox[3] + pad).min(canvas_h);
    let frac_y = clamp((py - y0) / (y1 - y0).max(1.0), 0.0, 1.0);

    let upper_w = smoothstep(0.84, 0.14, frac_y);
    let mid_chest = (clamp((0.84 - frac_y) / 0.84, 0.0, 1.0) * PI).sin();
    let dx = (px - torso_pivot[0]) * ((breath * 0.011 + chest_puff * 0.014) * mid_chest)
        + lean.sin() * (torso_pivot[1] - py) * upper_w;
    let dy = -(breath * 9.0 + chest_puff * 10.0) * upper_w
        + (1.0 - lean.cos()) * (torso_pivot[1] - py) * 0.35 * upper_w;
    [dx, dy]
}

pub struct RigController {
    pub manifest: Manifest,
    pub state_name: String,
    pub time: f32,
    pub state_time: f32,
    breath_phase: f32,
    tail_phase: f32,
    cur_state: StateSpec,

    // Gaze
    raw_pointer_x: f32,
    raw_pointer_y: f32,
    pointer_dist_norm: f32,
    pub pointer_active: bool,
    gaze_attention: f32,
    gaze_still_timer: f32,
    last_ptr_x: f32,
    last_ptr_y: f32,

    // Blink
    blink_value: f32,
    blink_timer: f32,
    blink_phase: f32,
    blink_duration: f32,
    pending_double_blink: bool,

    // Companion timers & hidden meters
    pub idle_elapsed: f32,
    pub sleepy_factor: f32,
    pub cumulative_work_sec: f32,
    pub overheat_tier: u8,
    pub overheat_vfx_scale: f32,
    pub blush_factor: f32,
    overload: f32,
    overload_hold_timer: f32,
    happiness: f32,

    reaction: ReactionOverlay,
    pat_sfx_cooldown: f32,
    rub_sfx_cooldown: f32,
    work_sfx_played_in_turn: bool,
    responding_sfx_cooldown: f32,

    smooth_nod_y: f32,
    smooth_crouch: f32,
    smooth_arm_lift_y: f32,
    smooth_fin_lift_y: f32,

    pub overrides: RigOverrides,
    pub vfx: VfxSystem,
    pub pending_sfx: Vec<SfxCue>,
    pub auto_state_changed: Option<String>,

    // Springs
    sp_head_x: Spring,
    sp_head_y: Spring,
    sp_head_tilt: Spring,
    sp_dorsal_fin: Spring,
    sp_tail_bend: Spring,
    sp_arm_l: Spring,
    sp_arm_r: Spring,
    sp_jaw: Spring,
    sp_recoil: Spring,
    sp_chest_puff: Spring,
    sp_neck_x: Spring,
    sp_neck_y: Spring,
    sp_chest_x: Spring,
    sp_chest_y: Spring,
    sp_abs_x: Spring,
    sp_abs_y: Spring,
    sp_arm_l_soft_x: Spring,
    sp_arm_l_soft_y: Spring,
    sp_arm_r_soft_x: Spring,
    sp_arm_r_soft_y: Spring,
    sp_pelvis_x: Spring,
    sp_pelvis_y: Spring,
    sp_thigh_x: Spring,
    sp_thigh_y: Spring,
    poke_springs: HashMap<&'static str, PokeSpring>,

    torso_bbox: [f32; 4],
    torso_pivot: [f32; 2],
    rng: FastRng,
}

impl RigController {
    pub fn new(manifest: Manifest) -> Self {
        let init = manifest
            .states
            .get("idle")
            .cloned()
            .expect("manifest must define idle state");

        let get_phys = |id: &str, dk: f32, dc: f32, dm: f32| -> Spring {
            if let Some(p) = manifest.layers.iter().find(|l| l.id == id).and_then(|l| l.physics) {
                Spring::new(p.stiffness, p.damping, p.mass)
            } else {
                Spring::new(dk, dc, dm)
            }
        };

        let (torso_bbox, torso_pivot) = manifest
            .layers
            .iter()
            .find(|l| l.id == "torso_base")
            .map(|l| {
                (
                    l.bbox,
                    [l.pivot[0] * manifest.canvas.width, l.pivot[1] * manifest.canvas.height],
                )
            })
            .unwrap_or(([370.0, 259.0, 1382.0, 1580.0], [876.0, 1440.0]));

        let mut poke_springs = HashMap::new();
        for &id in &["torso_base", "legs_base", "arm_left", "arm_right", "neck_collar"] {
            poke_springs.insert(
                id,
                PokeSpring {
                    sx: Spring::new(125.0, 7.2, 0.85),
                    sy: Spring::new(125.0, 7.2, 0.85),
                    frac_x: 0.5,
                    frac_y: 0.5,
                },
            );
        }

        let vfx = VfxSystem::new(manifest.rig_config.vfx.clone());
        let sp_dorsal_fin = get_phys("dorsal_fin", 65.0, 7.5, 0.7);
        let sp_tail_bend = get_phys("tail_back", 22.0, 3.4, 1.2);
        let sp_arm_l = get_phys("arm_left", 32.0, 5.2, 1.0);
        let sp_arm_r = get_phys("arm_right", 32.0, 5.2, 1.0);

        Self {
            manifest,
            state_name: "idle".to_string(),
            time: 0.0,
            state_time: 0.0,
            breath_phase: 0.0,
            tail_phase: 0.0,
            cur_state: init,
            raw_pointer_x: 0.0,
            raw_pointer_y: 0.0,
            pointer_dist_norm: 0.0,
            pointer_active: false,
            gaze_attention: 0.0,
            gaze_still_timer: 99.0,
            last_ptr_x: 0.0,
            last_ptr_y: 0.0,
            blink_value: 0.0,
            blink_timer: 2.6,
            blink_phase: -1.0,
            blink_duration: 0.17,
            pending_double_blink: false,
            idle_elapsed: 0.0,
            sleepy_factor: 0.0,
            cumulative_work_sec: 0.0,
            overheat_tier: 0,
            overheat_vfx_scale: 1.0,
            blush_factor: 0.0,
            overload: 0.0,
            overload_hold_timer: 0.0,
            happiness: 25.0,
            reaction: ReactionOverlay::default(),
            pat_sfx_cooldown: 0.0,
            rub_sfx_cooldown: 0.0,
            work_sfx_played_in_turn: false,
            responding_sfx_cooldown: 0.0,
            smooth_nod_y: 0.0,
            smooth_crouch: 0.0,
            smooth_arm_lift_y: 0.0,
            smooth_fin_lift_y: 0.0,
            overrides: RigOverrides::default(),
            vfx,
            pending_sfx: Vec::new(),
            auto_state_changed: None,
            sp_head_x: Spring::new(46.0, 9.2, 1.0),
            sp_head_y: Spring::new(46.0, 9.2, 1.0),
            sp_head_tilt: Spring::new(42.0, 8.2, 1.0),
            sp_dorsal_fin,
            sp_tail_bend,
            sp_arm_l,
            sp_arm_r,
            sp_jaw: Spring::new(140.0, 15.5, 1.0),
            sp_recoil: Spring::new(95.0, 7.5, 1.0),
            sp_chest_puff: Spring::new(38.0, 6.4, 1.0),
            sp_neck_x: Spring::new(105.0, 8.2, 0.8),
            sp_neck_y: Spring::new(105.0, 8.2, 0.8),
            sp_chest_x: Spring::new(82.0, 6.2, 1.0),
            sp_chest_y: Spring::new(76.0, 5.8, 1.0),
            sp_abs_x: Spring::new(90.0, 6.8, 0.95),
            sp_abs_y: Spring::new(84.0, 6.4, 0.95),
            sp_arm_l_soft_x: Spring::new(95.0, 7.2, 0.85),
            sp_arm_l_soft_y: Spring::new(95.0, 7.2, 0.85),
            sp_arm_r_soft_x: Spring::new(95.0, 7.2, 0.85),
            sp_arm_r_soft_y: Spring::new(95.0, 7.2, 0.85),
            sp_pelvis_x: Spring::new(88.0, 6.4, 1.0),
            sp_pelvis_y: Spring::new(82.0, 6.0, 1.0),
            sp_thigh_x: Spring::new(84.0, 6.4, 1.0),
            sp_thigh_y: Spring::new(80.0, 6.2, 1.0),
            poke_springs,
            torso_bbox,
            torso_pivot,
            rng: FastRng::from_time(),
        }
    }

    fn emit_sfx(&mut self, event: &'static str, is_rub: bool) {
        self.pending_sfx.push(SfxCue {
            event,
            happiness: self.happiness,
            is_rub,
        });
    }

    fn wake_from_drowsy(&mut self, trigger_startle: bool, transition_to_idle: bool) {
        let was_resting = self.state_name == "sleeping" || self.state_name == "drowsy";
        let was_sleepy = self.sleepy_factor > 0.25 || was_resting;
        self.idle_elapsed = 0.0;
        if was_resting && transition_to_idle {
            self.state_name = "idle".to_string();
            self.state_time = 0.0;
            self.auto_state_changed = Some("idle".to_string());
        }
        if was_sleepy && trigger_startle {
            self.sleepy_factor = 0.0;
            self.blink_phase = -1.0;
            self.blink_value = 0.0;
            self.sp_recoil.impulse(-2.2);
            self.sp_head_y.impulse(-0.95);
            self.sp_dorsal_fin.impulse(0.85);
            self.sp_chest_y.impulse(-52.0);
            self.reaction = ReactionOverlay {
                timer: 0.75,
                duration: 0.75,
                brow_delta: -0.45,
                squint_delta: -0.2,
                jaw_bump: 0.22,
                ..Default::default()
            };
            self.emit_sfx("touch_startle", false);
        }
    }

    fn apply_meter_delta(&mut self, key: &str, scale: f32) {
        if let Some((over, hap)) = zone_effect(key) {
            let d_over = over * scale;
            self.overload = clamp(self.overload + d_over, 0.0, 100.0);
            if d_over > 0.0 {
                self.overload_hold_timer = self.overload_hold_timer.max(1.4);
            }
            self.happiness = clamp(self.happiness + hap * scale, 0.0, 100.0);
        }
    }

    pub fn set_state(&mut self, name: &str, force_effects: bool) {
        if !self.manifest.states.contains_key(name) {
            return;
        }
        let prev = self.state_name.clone();
        let changed = prev != name;
        self.state_name = name.to_string();
        self.state_time = 0.0;

        if name != "idle" && name != "drowsy" && name != "sleeping" {
            self.wake_from_drowsy(prev == "idle" || prev == "drowsy" || prev == "sleeping", false);
        } else if name == "drowsy" {
            self.idle_elapsed = 300.0;
            self.cumulative_work_sec = 0.0;
            self.overload = 0.0;
        } else if name == "sleeping" {
            self.idle_elapsed = self.idle_elapsed.max(600.0);
            self.cumulative_work_sec = 0.0;
            self.overload = 0.0;
        } else if name == "idle" && (prev == "drowsy" || prev == "sleeping") {
            self.idle_elapsed = 0.0;
            self.sleepy_factor = 0.0;
        }

        if matches!(name, "idle" | "drowsy" | "sleeping" | "done" | "waiting" | "error") {
            self.work_sfx_played_in_turn = false;
        }

        if !changed && !force_effects {
            self.compute_overheat_and_blush();
            return;
        }

        match name {
            "error" => {
                self.sp_recoil.impulse(3.2);
                self.sp_head_tilt.impulse(-0.72);
                self.sp_chest_y.impulse(70.0);
                self.sp_abs_y.impulse(55.0);
                self.sp_pelvis_y.impulse(42.0);
                self.vfx.burst_error_fault();
                self.emit_sfx("state_error", false);
            }
            "done" => {
                self.sp_tail_bend.impulse(1.0);
                self.sp_chest_puff.impulse(0.85);
                self.sp_chest_y.impulse(-24.0);
                self.sp_arm_l.impulse(-0.18);
                self.sp_arm_r.impulse(0.18);
                self.sp_dorsal_fin.impulse(0.55);
                self.happiness = clamp(self.happiness + 6.0, 0.0, 100.0);
                self.overload = clamp(self.overload - 8.0, 0.0, 100.0);
                self.cumulative_work_sec = (self.cumulative_work_sec - 45.0).max(0.0);
                self.vfx.burst_done_sparkles(24);
                self.emit_sfx("state_done", false);
            }
            "waiting" => {
                self.sp_head_tilt.impulse(0.32);
                self.sp_dorsal_fin.impulse(0.52);
                self.sp_head_y.impulse(-0.18);
                self.sp_tail_bend.impulse(0.45);
                self.vfx.burst_waiting_prompt(8);
                self.emit_sfx("state_waiting", false);
            }
            "working" => {
                if force_effects || !self.work_sfx_played_in_turn {
                    self.work_sfx_played_in_turn = true;
                    self.emit_sfx("state_working", false);
                }
            }
            "thinking" => {
                if force_effects || !self.work_sfx_played_in_turn {
                    self.work_sfx_played_in_turn = true;
                    self.emit_sfx("state_thinking", false);
                }
            }
            "responding" => {
                if force_effects || self.responding_sfx_cooldown <= 0.0 {
                    self.responding_sfx_cooldown = 6.0;
                    self.emit_sfx("state_responding", false);
                }
            }
            _ => {}
        }
        self.compute_overheat_and_blush();
    }

    pub fn set_pointer_normalized(&mut self, nx: f32, ny: f32, dist_norm: Option<f32>) {
        let cx = clamp(nx, -2.5, 2.5);
        let cy = clamp(ny, -2.5, 2.5);
        let mv = (cx - self.last_ptr_x).hypot(cy - self.last_ptr_y);
        self.last_ptr_x = cx;
        self.last_ptr_y = cy;
        self.raw_pointer_x = cx;
        self.raw_pointer_y = cy;
        self.pointer_dist_norm = dist_norm.unwrap_or_else(|| cx.hypot(cy));
        self.pointer_active = true;
        if mv > 0.008 {
            self.gaze_attention = clamp(self.gaze_attention + (mv * 5.0).min(1.0), 0.0, 1.0);
            self.gaze_still_timer = 0.0;
        }
    }

    pub fn set_global_pointer(&mut self, dx_norm: f32, dy_norm: f32, dist_px: f32) {
        self.set_pointer_normalized(dx_norm, dy_norm, Some(dist_px / 520.0));
    }

    pub fn trigger_blink(&mut self) {
        self.blink_phase = 0.0;
        self.blink_duration = 0.17;
    }

    pub fn simulate_work_time(&mut self, sec: f32) {
        let s = sec.max(0.0);
        self.cumulative_work_sec = s;
        if s > 0.0 {
            self.idle_elapsed = 0.0;
            self.sleepy_factor = 0.0;
        } else {
            self.overload = 0.0;
        }
        self.compute_overheat_and_blush();
    }

    fn compute_overheat_and_blush(&mut self) -> f32 {
        if self.state_name == "error" {
            self.overheat_tier = 3;
            self.overheat_vfx_scale = 1.0;
            0.0
        } else if self.sleepy_factor > 0.35
            || matches!(self.state_name.as_str(), "drowsy" | "sleeping")
        {
            self.overheat_tier = 0;
            self.overheat_vfx_scale = 1.0;
            0.0
        } else {
            let is_active_work = matches!(self.state_name.as_str(), "thinking" | "working");
            let work_tier = if !is_active_work {
                0
            } else if self.cumulative_work_sec >= 1800.0 {
                2
            } else if self.cumulative_work_sec >= 600.0 {
                1
            } else {
                0
            };
            let meter_tier = if self.overload >= 78.0 {
                2
            } else if self.overload >= 40.0 {
                1
            } else {
                0
            };
            self.overheat_tier = work_tier.max(meter_tier);
            self.overheat_vfx_scale = if meter_tier > work_tier { 0.5 } else { 1.0 };
            smoothstep(20.0, 82.0, self.overload) * 0.85
        }
    }

    pub fn sync_server_work_time(&mut self, sec: f32) {
        if sec > self.cumulative_work_sec {
            self.cumulative_work_sec = sec;
        }
    }

    pub fn advance_wall_clock(&mut self, wall_dt: f32) {
        let dt = wall_dt.clamp(0.0, 3600.0);
        if dt <= 0.0 {
            return;
        }
        if matches!(self.state_name.as_str(), "idle" | "drowsy" | "sleeping") {
            self.idle_elapsed += dt;
            if self.idle_elapsed >= 300.0
                || matches!(self.state_name.as_str(), "drowsy" | "sleeping")
            {
                self.cumulative_work_sec = 0.0;
            } else {
                self.cumulative_work_sec = (self.cumulative_work_sec - dt * 2.0).max(0.0);
            }
        } else if matches!(self.state_name.as_str(), "thinking" | "working") {
            self.idle_elapsed = 0.0;
            self.cumulative_work_sec += dt;
        } else {
            self.idle_elapsed = 0.0;
        }

        if self.overload_hold_timer > 0.0 {
            self.overload_hold_timer = (self.overload_hold_timer - dt).max(0.0);
        }
        if self.overload > 0.0 && self.overload_hold_timer <= 0.0 {
            let cool = match self.state_name.as_str() {
                "done" => 7.5,
                "idle" => 5.0,
                _ => 3.8,
            };
            self.overload = (self.overload - dt * cool).max(0.0);
        }
    }

    fn compute_poke_dir(&mut self, hit: &HitResult, dx_px: f32, dy_px: f32) -> [f32; 2] {
        let mag = dx_px.hypot(dy_px);
        if mag > 1.5 {
            return [dx_px / mag, dy_px / mag];
        }
        let centers = &self.manifest.rig_config.zone_centers;
        let [cx, cy] = if hit.zone == "chest" {
            let key = if hit.norm_x < 0.5 { "chestRight" } else { "chestLeft" };
            centers.get(key).copied().unwrap_or(if hit.norm_x < 0.5 { [0.39, 0.305] } else { [0.61, 0.305] })
        } else if hit.zone == "thighs" {
            let key = if hit.norm_x < 0.5 { "thighRight" } else { "thighLeft" };
            centers.get(key).copied().unwrap_or(if hit.norm_x < 0.5 { [0.41, 0.695] } else { [0.59, 0.695] })
        } else {
            centers.get(&hit.zone).copied().unwrap_or_else(|| default_zone_center(&hit.zone))
        };
        let mut vx = cx - hit.norm_x;
        let mut vy = cy - hit.norm_y;
        let m = vx.hypot(vy);
        if m < 0.018 {
            let a = self.rng.f32() * PI * 2.0;
            return [a.cos() * 0.65, a.sin() * 0.65 + 0.25];
        }
        vx /= m;
        vy /= m;
        let jitter = (self.rng.f32() - 0.5) * 0.48;
        let (s, c) = jitter.sin_cos();
        [vx * c - vy * s, vx * s + vy * c]
    }

    fn apply_muscle_impulse(&mut self, hit: &HitResult, dir_x: f32, dir_y: f32, strength: f32) {
        if hit.material != "muscle" {
            return;
        }
        if let Some(ps) = self.poke_springs.get_mut(hit.layer_id.as_str()) {
            ps.frac_x = hit.frac_x;
            ps.frac_y = hit.frac_y;
            ps.sx.impulse(clamp(dir_x * 175.0 * strength, -230.0, 230.0));
            ps.sy.impulse(clamp(dir_y * 175.0 * strength, -230.0, 230.0));
        }

        let ix = clamp(dir_x * 130.0 * strength, -195.0, 195.0);
        let iy = clamp(dir_y * 130.0 * strength, -195.0, 195.0);
        let pulling_down = dir_y > 0.0;

        match hit.zone.as_str() {
            "neck" => {
                self.sp_neck_x.impulse(ix * 0.72);
                self.sp_neck_y.impulse(iy * 0.72);
                self.sp_chest_x.impulse(ix * 0.22);
                self.sp_chest_y.impulse(iy * if pulling_down { 0.34 } else { 0.22 });
            }
            "chest" => {
                self.sp_chest_x.impulse(ix);
                self.sp_chest_y.impulse(iy);
                self.sp_neck_x.impulse(ix * 0.18);
                self.sp_neck_y.impulse(iy * if pulling_down { 0.36 } else { 0.20 });
                self.sp_abs_x.impulse(ix * 0.18);
                self.sp_abs_y.impulse(iy * if pulling_down { 0.28 } else { 0.20 });
                if hit.norm_x >= 0.5 {
                    self.sp_arm_l_soft_x.impulse(ix * 0.22);
                    self.sp_arm_l_soft_y.impulse(iy * 0.20);
                } else {
                    self.sp_arm_r_soft_x.impulse(ix * 0.22);
                    self.sp_arm_r_soft_y.impulse(iy * 0.20);
                }
            }
            "abs" => {
                self.sp_abs_x.impulse(ix);
                self.sp_abs_y.impulse(iy);
                self.sp_chest_x.impulse(ix * 0.20);
                self.sp_chest_y.impulse(iy * if pulling_down { 0.24 } else { 0.34 });
                self.sp_pelvis_x.impulse(ix * 0.22);
                self.sp_pelvis_y.impulse(iy * if pulling_down { 0.34 } else { 0.24 });
            }
            "arm_left" => {
                self.sp_arm_l_soft_x.impulse(ix * 0.85);
                self.sp_arm_l_soft_y.impulse(iy * 0.85);
                self.sp_chest_x.impulse(ix * 0.34);
                self.sp_chest_y.impulse(iy * 0.30);
            }
            "arm_right" => {
                self.sp_arm_r_soft_x.impulse(ix * 0.85);
                self.sp_arm_r_soft_y.impulse(iy * 0.85);
                self.sp_chest_x.impulse(ix * 0.34);
                self.sp_chest_y.impulse(iy * 0.30);
            }
            "pelvis" => {
                self.sp_pelvis_x.impulse(ix * 1.12);
                self.sp_pelvis_y.impulse(iy * 1.12);
                self.sp_thigh_x.impulse(ix * 0.36);
                self.sp_thigh_y.impulse(iy * if pulling_down { 0.42 } else { 0.30 });
                self.sp_abs_x.impulse(ix * 0.20);
                self.sp_abs_y.impulse(iy * if pulling_down { 0.22 } else { 0.32 });
                if hit.layer_id == "legs_base" {
                    if let Some(tps) = self.poke_springs.get_mut("torso_base") {
                        let pad = 16.0;
                        let bx0 = (self.torso_bbox[0] - pad).max(0.0);
                        let by0 = (self.torso_bbox[1] - pad).max(0.0);
                        let bw = ((self.torso_bbox[2] + pad).min(self.manifest.canvas.width) - bx0).max(1.0);
                        let bh = ((self.torso_bbox[3] + pad).min(self.manifest.canvas.height) - by0).max(1.0);
                        tps.frac_x = clamp((hit.x - bx0) / bw, 0.25, 0.75);
                        tps.frac_y = clamp((hit.y - by0) / bh, 0.72, 0.98);
                        tps.sx.impulse(clamp(dir_x * 170.0 * strength, -220.0, 220.0));
                        tps.sy.impulse(clamp(dir_y * 170.0 * strength, -220.0, 220.0));
                    }
                }
            }
            "thighs" => {
                self.sp_thigh_x.impulse(ix);
                self.sp_thigh_y.impulse(iy);
                self.sp_pelvis_x.impulse(ix * 0.40);
                self.sp_pelvis_y.impulse(iy * if pulling_down { 0.48 } else { 0.34 });
            }
            _ => {}
        }
    }

    pub fn handle_poke(&mut self, hit: &HitResult, dx_px: f32, dy_px: f32) {
        let was_drowsy = self.sleepy_factor > 0.25;
        self.wake_from_drowsy(true, true);

        let [dir_x, dir_y] = self.compute_poke_dir(hit, dx_px, dy_px);
        let side_sign = if hit.norm_x < 0.5 { 1.0 } else { -1.0 };
        let glance_x = clamp((hit.norm_x - 0.5) * 2.2, -0.55, 0.55);
        let _glance_y = clamp((hit.norm_y - 0.14) * 1.4, -0.45, 0.65);

        let scale = if hit.material == "armor" && hit.zone != "head" && hit.zone != "dorsal_fin" {
            0.25
        } else {
            1.0
        };
        self.apply_meter_delta(&hit.zone, scale);

        if hit.material == "muscle" {
            self.apply_muscle_impulse(hit, dir_x, dir_y, 1.0);
        }

        let sfx_for_mat = if hit.material == "muscle" { "touch_muscle" } else { "touch_armor" };

        match hit.zone.as_str() {
            "head" | "dorsal_fin" => {
                self.sp_dorsal_fin.impulse(side_sign * 0.85);
                self.sp_head_tilt.impulse(side_sign * 0.28);
                self.sp_head_y.impulse(-0.32);
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.55,
                        duration: 0.55,
                        brow_delta: if hit.zone == "dorsal_fin" { -0.35 } else { -0.18 },
                        gaze_x: glance_x,
                        gaze_y: -0.45,
                        ..Default::default()
                    };
                    self.emit_sfx("touch_armor", false);
                }
            }
            "neck" => {
                self.sp_head_y.impulse(-0.35);
                self.sp_dorsal_fin.impulse(side_sign * 0.4);
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.6,
                        duration: 0.6,
                        brow_delta: 0.25,
                        brow_asym: 0.22,
                        gaze_x: glance_x,
                        gaze_y: 0.25,
                        ..Default::default()
                    };
                    self.emit_sfx(sfx_for_mat, false);
                }
            }
            "chest" => {
                if hit.material == "muscle" {
                    self.sp_chest_puff.impulse(-0.28);
                }
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.65,
                        duration: 0.65,
                        brow_delta: -0.25,
                        gaze_x: glance_x,
                        gaze_y: 0.42,
                        ..Default::default()
                    };
                    self.emit_sfx(sfx_for_mat, false);
                }
            }
            "abs" => {
                if hit.material == "muscle" {
                    self.sp_recoil.impulse(0.65);
                }
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.65,
                        duration: 0.65,
                        brow_delta: 0.22,
                        squint_delta: 0.14,
                        gaze_x: glance_x,
                        gaze_y: 0.55,
                        ..Default::default()
                    };
                    self.emit_sfx(sfx_for_mat, false);
                }
            }
            "arm_left" | "arm_right" | "hand_left" | "hand_right" => {
                let is_left = hit.zone == "arm_left" || hit.zone == "hand_left";
                let swing = if hit.zone.starts_with("hand_") { 0.34 } else { 0.42 };
                if is_left {
                    self.sp_arm_l.impulse(-swing);
                } else {
                    self.sp_arm_r.impulse(swing);
                }
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.55,
                        duration: 0.55,
                        brow_delta: -0.15,
                        gaze_x: glance_x,
                        gaze_y: 0.32,
                        ..Default::default()
                    };
                    self.emit_sfx(sfx_for_mat, false);
                }
            }
            "pelvis" => {
                if hit.material == "muscle" {
                    self.sp_recoil.impulse(1.45);
                    self.sp_tail_bend.impulse(1.15);
                    self.sp_dorsal_fin.impulse(-0.70);
                }
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.95,
                        duration: 0.95,
                        brow_delta: 0.62,
                        brow_asym: 0.25,
                        squint_delta: 0.26,
                        gaze_x: glance_x,
                        gaze_y: 0.62,
                        jaw_bump: 0.24,
                    };
                    self.emit_sfx(if hit.material == "muscle" { "touch_startle" } else { "touch_armor" }, false);
                }
            }
            "thighs" => {
                if hit.material == "muscle" {
                    self.sp_tail_bend.impulse(0.65);
                }
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.72,
                        duration: 0.72,
                        brow_delta: 0.36,
                        squint_delta: 0.16,
                        gaze_x: glance_x,
                        gaze_y: 0.65,
                        ..Default::default()
                    };
                    self.emit_sfx(sfx_for_mat, false);
                }
            }
            "feet" => {
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.5,
                        duration: 0.5,
                        brow_delta: -0.1,
                        gaze_x: glance_x,
                        gaze_y: 0.68,
                        ..Default::default()
                    };
                    self.emit_sfx("touch_armor", false);
                }
            }
            "tail" => {
                let imp = if dir_x.abs() > 0.01 { dir_x * 1.45 } else { 1.35 };
                self.sp_tail_bend.impulse(clamp(imp, -1.65, 1.65));
                self.sp_recoil.impulse(0.85);
                self.sp_head_tilt.impulse(0.24);
                if !was_drowsy {
                    self.reaction = ReactionOverlay {
                        timer: 0.75,
                        duration: 0.75,
                        brow_delta: 0.28,
                        gaze_x: 0.55,
                        gaze_y: 0.45,
                        jaw_bump: 0.14,
                        ..Default::default()
                    };
                    self.emit_sfx("touch_tail", false);
                }
            }
            _ => {}
        }
    }

    pub fn handle_pet(&mut self, hit: &HitResult, dx_px: f32, dy_px: f32) {
        if hit.zone != "head" && hit.zone != "dorsal_fin" {
            return;
        }
        self.wake_from_drowsy(false, true);
        let key = if hit.zone == "dorsal_fin" { "fin_pat" } else { "head_pat" };
        self.apply_meter_delta(key, 0.35);
        self.cumulative_work_sec = (self.cumulative_work_sec - 4.0).max(0.0);

        let raw_lean = clamp(dx_px * 0.0045, -0.12, 0.12);
        let cur_tilt = self.sp_head_tilt.x;
        let room = if cur_tilt * raw_lean > 0.0 {
            (1.0 - cur_tilt.abs() / 0.13).max(0.0)
        } else {
            1.0
        };
        self.sp_head_tilt.impulse(raw_lean * room);
        self.sp_dorsal_fin.impulse(-raw_lean * 0.95);
        self.sp_tail_bend.impulse(raw_lean * 1.2);
        self.sp_head_y.impulse(clamp(dy_px * 0.008, -0.14, 0.14));

        self.reaction = ReactionOverlay {
            timer: 0.85,
            duration: 0.85,
            brow_delta: -0.42,
            squint_delta: 0.30,
            gaze_x: 0.0,
            gaze_y: -0.22,
            ..Default::default()
        };

        if self.pat_sfx_cooldown <= 0.0 {
            self.pat_sfx_cooldown = 0.48;
            self.vfx.spawn_happy_sparkle(hit.x, hit.y - 24.0, 3);
            self.emit_sfx("touch_pat", false);
        }
    }

    pub fn handle_rub(&mut self, hit: &HitResult, dx_px: f32, dy_px: f32) {
        if hit.zone == "head" || hit.zone == "dorsal_fin" {
            self.handle_pet(hit, dx_px, dy_px);
            return;
        }
        self.wake_from_drowsy(false, true);
        let mag = dx_px.hypot(dy_px);
        if mag < 0.5 {
            return;
        }
        let dir_x = dx_px / mag;
        let dir_y = dy_px / mag;
        let speed_scale = clamp(mag / 16.0, 0.25, 1.35);
        let glance_x = clamp((hit.norm_x - 0.5) * 2.1, -0.55, 0.55);
        let glance_y = clamp((hit.norm_y - 0.14) * 1.4, -0.45, 0.65);

        let stroke_units = clamp(mag, 0.0, 28.0) / 115.0;
        let meter_scale = if hit.material == "muscle" || hit.zone == "tail" {
            stroke_units
        } else {
            stroke_units * 0.22
        };
        self.apply_meter_delta(&hit.zone, meter_scale);

        if hit.material == "muscle" {
            self.apply_muscle_impulse(hit, dir_x, dir_y, 0.68 * speed_scale);
        }

        if hit.zone == "tail" {
            self.sp_tail_bend.impulse(clamp(dir_x * 0.42 * speed_scale, -0.65, 0.65));
            self.reaction = ReactionOverlay {
                timer: 0.65,
                duration: 0.65,
                brow_delta: 0.22,
                gaze_x: 0.52,
                gaze_y: 0.42,
                ..Default::default()
            };
            if self.rub_sfx_cooldown <= 0.0 {
                self.rub_sfx_cooldown = 0.42;
                self.emit_sfx("touch_tail", true);
            }
            return;
        }

        if hit.zone == "arm_left" || hit.zone == "hand_left" {
            self.sp_arm_l.impulse(clamp(-dir_x * 0.14 * speed_scale, -0.25, 0.25));
        } else if hit.zone == "arm_right" || hit.zone == "hand_right" {
            self.sp_arm_r.impulse(clamp(-dir_x * 0.14 * speed_scale, -0.25, 0.25));
        }

        if hit.zone == "pelvis" && hit.material == "muscle" {
            self.reaction = ReactionOverlay {
                timer: 0.85,
                duration: 0.85,
                brow_delta: 0.55,
                brow_asym: 0.22,
                squint_delta: 0.24,
                gaze_x: glance_x,
                gaze_y: 0.60,
                jaw_bump: 0.16,
            };
        } else if hit.zone == "thighs" && hit.material == "muscle" {
            self.reaction = ReactionOverlay {
                timer: 0.7,
                duration: 0.7,
                brow_delta: 0.30,
                squint_delta: 0.14,
                gaze_x: glance_x,
                gaze_y: 0.62,
                ..Default::default()
            };
        } else {
            self.reaction = ReactionOverlay {
                timer: 0.6,
                duration: 0.6,
                brow_delta: if hit.zone == "chest" { -0.18 } else { 0.12 },
                gaze_x: glance_x,
                gaze_y: glance_y,
                ..Default::default()
            };
        }

        if self.rub_sfx_cooldown <= 0.0 {
            self.rub_sfx_cooldown = 0.44;
            if hit.zone == "pelvis" && hit.material == "muscle" {
                self.emit_sfx("touch_startle", true);
            } else {
                self.emit_sfx(if hit.material == "muscle" { "touch_muscle" } else { "touch_armor" }, true);
            }
        }
    }

    fn update_blink(&mut self, dt: f32, react_squint: f32) {
        if let Some(ov) = self.overrides.blink {
            self.blink_value = ov;
            return;
        }
        if self.state_name == "sleeping" {
            self.blink_phase = -1.0;
            let nod_cycle = (self.time * 0.72).sin() * 0.5 + 0.5;
            let sleep_lid = clamp(0.54 + nod_cycle.powf(1.4) * 0.11 + react_squint, 0.48, 0.72);
            self.blink_value = lerp(self.blink_value, sleep_lid, 1.0 - (-4.5 * dt).exp());
            return;
        }

        let base_lid = match self.state_name.as_str() {
            "thinking" => 0.28,
            "working" => 0.12,
            "waiting" => 0.06,
            "error" => 0.14,
            "done" => 0.34,
            "drowsy" => {
                let c = (self.time * 0.85).sin() * 0.5 + 0.5;
                clamp(0.28 + c.powf(1.25) * 0.18, 0.26, 0.47)
            }
            "idle" => smoothstep(60.0, 95.0, self.happiness) * 0.14,
            _ => 0.0,
        };
        let max_base = if self.state_name == "drowsy" { 0.46 } else { 0.85 };
        let target_lid = clamp(base_lid + react_squint, 0.0, max_base);

        if self.blink_phase >= 0.0 {
            self.blink_phase += dt / self.blink_duration;
            if self.blink_phase >= 1.0 {
                self.blink_phase = -1.0;
                self.blink_value = target_lid;
                if self.pending_double_blink {
                    self.pending_double_blink = false;
                    self.blink_timer = 0.12;
                } else {
                    let slow = if self.state_name == "thinking" || self.sleepy_factor > 0.3 { 1.45 } else { 1.0 };
                    self.blink_timer = (2.4 + self.rng.f32() * 3.4) * slow;
                }
            } else {
                let p = self.blink_phase;
                if p < 0.38 {
                    let t = p / 0.38;
                    self.blink_value = lerp(target_lid, 1.0, t * t * (3.0 - 2.0 * t));
                } else if p < 0.52 {
                    self.blink_value = 1.0;
                } else {
                    let t = (p - 0.52) / 0.48;
                    self.blink_value = lerp(1.0, target_lid, t * t * (3.0 - 2.0 * t));
                }
            }
        } else {
            self.blink_timer -= dt;
            if self.blink_timer <= 0.0 {
                self.blink_phase = 0.0;
                let slow = if self.sleepy_factor > 0.3 {
                    0.20
                } else if self.state_name == "thinking" {
                    0.08
                } else {
                    0.0
                };
                self.blink_duration = 0.15 + self.rng.f32() * 0.05 + slow;
                self.pending_double_blink = self.sleepy_factor < 0.3 && self.rng.f32() < 0.18;
            }
            self.blink_value = lerp(self.blink_value, target_lid, 1.0 - (-10.0 * dt).exp());
        }
    }

    fn compute_speech_jaw(t: f32) -> f32 {
        let phrase_wave = (t * 1.15).sin() * 0.5 + 0.5;
        let phrase_gate = smoothstep(0.12, 0.30, phrase_wave);
        let syl_a = (t * 6.6).sin().max(0.0).powf(1.25);
        let syl_b = (t * 10.1 + 1.3).sin().max(0.0).powf(1.5);
        let stress = 0.68 + 0.32 * (t * 2.7 + 0.6).sin();
        clamp((0.58 * syl_a + 0.42 * syl_b) * stress * phrase_gate, 0.08, 1.0)
    }

    /// Update rig physics, expressions, and VFX, writing per-layer poses into `poses`.
    /// `audio` is a reserved Track 2 extension hook for WASAPI loopback reactivity.
    pub fn update(
        &mut self,
        dt: f32,
        wall_dt: f32,
        audio: Option<&AudioReactiveInput>,
        poses: &mut HashMap<String, LayerPose>,
    ) {
        let safe_dt = dt.clamp(0.0, 0.08);
        let real_dt = wall_dt.max(safe_dt).min(3600.0);
        self.time += safe_dt;
        self.state_time += real_dt;
        self.pat_sfx_cooldown = (self.pat_sfx_cooldown - safe_dt).max(0.0);
        self.rub_sfx_cooldown = (self.rub_sfx_cooldown - safe_dt).max(0.0);
        self.responding_sfx_cooldown = (self.responding_sfx_cooldown - real_dt).max(0.0);

        self.advance_wall_clock(real_dt);

        if self.happiness > 25.0 {
            self.happiness = (self.happiness - real_dt * 0.06).max(25.0);
        } else if self.happiness < 25.0 {
            self.happiness = (self.happiness + real_dt * 0.12).min(25.0);
        }

        // Auto-transition: idle -> drowsy (5m) -> sleeping (10m)
        if matches!(self.state_name.as_str(), "idle" | "drowsy")
            && self.idle_elapsed >= 600.0
            && self.manifest.states.contains_key("sleeping")
        {
            self.set_state("sleeping", false);
            self.auto_state_changed = Some("sleeping".to_string());
        } else if self.state_name == "idle"
            && self.idle_elapsed >= 300.0
            && self.manifest.states.contains_key("drowsy")
        {
            self.set_state("drowsy", false);
            self.auto_state_changed = Some("drowsy".to_string());
        }

        let target_sleepy = match self.state_name.as_str() {
            "sleeping" => 1.0,
            "drowsy" => 0.58,
            _ => 0.0,
        };
        self.sleepy_factor = lerp(self.sleepy_factor, target_sleepy, 1.0 - (-1.5 * safe_dt).exp());

        let target_blush = self.compute_overheat_and_blush();
        self.blush_factor = lerp(self.blush_factor, target_blush, 1.0 - (-5.0 * safe_dt).exp());

        let mut react_strength = 0.0;
        if self.reaction.timer > 0.0 {
            self.reaction.timer = (self.reaction.timer - safe_dt).max(0.0);
            let u = self.reaction.timer / self.reaction.duration.max(0.05);
            react_strength = smoothstep(0.0, 0.35, u);
        }

        // Cross-fade state parameters
        if let Some(target) = self.manifest.states.get(&self.state_name) {
            let k = 1.0 - (-6.5 * safe_dt).exp();
            for i in 0..3 {
                self.cur_state.eye_color[i] = lerp(self.cur_state.eye_color[i], target.eye_color[i], k);
            }
            self.cur_state.eye_intensity = lerp(self.cur_state.eye_intensity, target.eye_intensity, k);
            self.cur_state.eye_pulse_speed = lerp(self.cur_state.eye_pulse_speed, target.eye_pulse_speed, k);
            self.cur_state.eye_pulse_amp = lerp(self.cur_state.eye_pulse_amp, target.eye_pulse_amp, k);
            self.cur_state.breath_speed = lerp(self.cur_state.breath_speed, target.breath_speed, k);
            self.cur_state.breath_amp = lerp(self.cur_state.breath_amp, target.breath_amp, k);
            self.cur_state.brow_angle = lerp(self.cur_state.brow_angle, target.brow_angle, k);
            self.cur_state.brow_offset_y = lerp(self.cur_state.brow_offset_y, target.brow_offset_y, k);
            self.cur_state.jaw_target = lerp(self.cur_state.jaw_target, target.jaw_target, k);
            self.cur_state.tail_wag_speed = lerp(self.cur_state.tail_wag_speed, target.tail_wag_speed, k);
            self.cur_state.tail_wag_amp = lerp(self.cur_state.tail_wag_amp, target.tail_wag_amp, k);
            self.cur_state.head_tilt_bias = lerp(self.cur_state.head_tilt_bias, target.head_tilt_bias, k);
        }

        let phys_str = self.overrides.physics_strength;
        let happy_boost = smoothstep(50.0, 95.0, self.happiness);
        let audio_bass = audio.map(|a| if a.is_speech { 0.0 } else { a.low_energy }).unwrap_or(0.0);

        // Continuous phases
        let eff_breath_speed = lerp(self.cur_state.breath_speed, 0.22, self.sleepy_factor);
        let eff_breath_amp = lerp(self.cur_state.breath_amp, 1.22, self.sleepy_factor);
        self.breath_phase += safe_dt * eff_breath_speed * PI * 2.0;
        self.tail_phase += safe_dt * (self.cur_state.tail_wag_speed * (1.0 + happy_boost * 0.22)) * PI * 2.0;

        let breath = (self.breath_phase.sin() * 0.5 + 0.5) * eff_breath_amp;
        let breath_signed = self.breath_phase.sin() * eff_breath_amp;
        let body_sway = ((self.time * 0.85).sin() * 0.55 + (self.time * 0.37).sin() * 0.45)
            * (1.0 - self.sleepy_factor * 0.5);

        // Gaze tracking
        self.gaze_still_timer += safe_dt;
        if self.gaze_still_timer > 1.8 || !self.pointer_active || self.pointer_dist_norm > 1.35 {
            self.gaze_attention = lerp(self.gaze_attention, 0.0, 1.0 - (-1.6 * safe_dt).exp());
        }

        let dist_falloff = 1.0 / (1.0 + ((self.pointer_dist_norm - 0.35).max(0.0) * 0.85).powi(2));
        let clamped_ptr_x = (self.raw_pointer_x * 1.05).tanh() * 0.48 * dist_falloff;
        let clamped_ptr_y = (self.raw_pointer_y * 1.05).tanh() * 0.48 * dist_falloff;

        let (auto_look_x, auto_look_y) = match self.state_name.as_str() {
            "thinking" => (0.28 + (self.time * 0.55).sin() * 0.18, -0.26 + (self.time * 0.42).cos() * 0.10),
            "working" => {
                let sp = (self.time * 0.55) % 1.0;
                let sweep = if sp < 0.72 {
                    lerp(-0.34, 0.34, smoothstep(0.0, 0.72, sp))
                } else {
                    lerp(0.34, -0.34, smoothstep(0.72, 1.0, sp))
                };
                (sweep, 0.08 + (self.time * 1.2).sin() * 0.05)
            }
            "waiting" => ((self.time * 0.75).sin() * 0.08, -0.14 + (self.time * 1.1).sin() * 0.03),
            "responding" => ((self.time * 0.85).sin() * 0.10, (self.time * 1.6).sin() * 0.06),
            "done" => ((self.time * 0.7).sin() * 0.12, -0.08),
            "sleeping" => (0.0, 0.18),
            "drowsy" => ((self.time * 0.30).sin() * 0.10, 0.14),
            _ => ((self.time * 0.44).sin() * 0.20, (self.time * 0.29 + 0.8).sin() * 0.12),
        };

        let ptr_blend = match self.state_name.as_str() {
            "sleeping" => self.gaze_attention * 0.08,
            "drowsy" => self.gaze_attention * 0.35,
            _ => self.gaze_attention,
        };
        let mut look_x = lerp(auto_look_x, clamped_ptr_x, ptr_blend);
        let mut look_y = lerp(auto_look_y, clamped_ptr_y, ptr_blend);
        if react_strength > 0.01 {
            look_x = lerp(look_x, self.reaction.gaze_x, react_strength * 0.85);
            look_y = lerp(look_y, self.reaction.gaze_y, react_strength * 0.85);
        }
        if let Some(gx) = self.overrides.gaze_x { look_x = gx; }
        if let Some(gy) = self.overrides.gaze_y { look_y = gy; }

        let head_x = self.sp_head_x.step(look_x, safe_dt, phys_str);
        let head_y = self.sp_head_y.step(look_y, safe_dt, phys_str);

        let chest_puff_goal = match self.state_name.as_str() {
            "done" => 0.28,
            "thinking" => -0.36,
            "working" => -0.10,
            "sleeping" => -0.24,
            "drowsy" => -0.14,
            _ => 0.0,
        };
        let chest_puff = self.sp_chest_puff.step(chest_puff_goal, safe_dt, 1.0);

        let mut tilt_target = self.cur_state.head_tilt_bias + head_x * 0.055 + (self.time * 0.7).sin() * 0.012;
        match self.state_name.as_str() {
            "thinking" => tilt_target += (self.time * 0.95).sin() * 0.022,
            "working" => tilt_target += (self.time * 2.6).sin() * 0.014,
            "waiting" => tilt_target = self.cur_state.head_tilt_bias + head_x * 0.035 + (self.time * 1.1).sin() * 0.015,
            "responding" => tilt_target += (self.time * 2.8).sin() * 0.032,
            "sleeping" => tilt_target = self.cur_state.head_tilt_bias + (self.time * 0.55).sin() * 0.035,
            "drowsy" => tilt_target = self.cur_state.head_tilt_bias + head_x * 0.035 + (self.time * 0.65).sin() * 0.032,
            _ => {}
        }
        if let Some(t) = self.overrides.head_tilt { tilt_target = t; }

        let raw_head_tilt = self.sp_head_tilt.step(tilt_target, safe_dt, phys_str);
        let head_tilt = if self.overrides.head_tilt.is_some() {
            raw_head_tilt
        } else {
            clamp(raw_head_tilt, -0.12, 0.12)
        };
        self.sp_head_tilt.x = clamp(self.sp_head_tilt.x, -0.14, 0.14);
        let recoil = self.sp_recoil.step(0.0, safe_dt, phys_str);

        let fin_lag = self.sp_dorsal_fin.step(-self.sp_head_tilt.v * 0.06 - self.sp_head_x.v * 0.025, safe_dt, 1.0) * phys_str;
        let tail_active = self.tail_phase.sin() * 0.105 * self.cur_state.tail_wag_amp * (1.0 + happy_boost * 0.18 + audio_bass * 0.25)
            + (self.tail_phase * 0.5 + 0.7).sin() * 0.03 * self.cur_state.tail_wag_amp;
        let tail_inertia = self.sp_tail_bend.step(-head_x * 0.045 - self.sp_head_x.v * 0.02, safe_dt, 1.0) * phys_str;
        let tail_bend = tail_active + tail_inertia;

        let arm_bias = match self.state_name.as_str() {
            "done" => 0.032,
            "thinking" => -0.024,
            "working" => -0.012,
            _ => 0.0,
        };
        let arm_imp = -self.sp_head_x.v * 0.015 * phys_str;
        let arm_l_rot = self.sp_arm_l.step(-breath * 0.022 - arm_bias + body_sway * 0.010 + arm_imp, safe_dt, 1.0);
        let arm_r_rot = self.sp_arm_r.step(breath * 0.022 + arm_bias + body_sway * 0.010 + arm_imp, safe_dt, 1.0);

        let react_squint = react_strength * self.reaction.squint_delta;
        self.update_blink(safe_dt, react_squint);

        let mut jaw_goal = self.cur_state.jaw_target + react_strength * self.reaction.jaw_bump;
        if self.state_name == "responding" {
            jaw_goal = Self::compute_speech_jaw(self.time);
        } else if self.state_name == "error" {
            jaw_goal = 0.24 + (self.time * 7.5).sin().abs() * 0.10;
        }
        if let Some(j) = self.overrides.jaw { jaw_goal = j; }
        let jaw_open = clamp(self.sp_jaw.step(jaw_goal, safe_dt, 1.0), 0.0, 1.1);

        // Full-suit soft-muscle secondary springs
        let breath_accel = self.breath_phase.cos() * eff_breath_amp;
        let hvx = self.sp_head_x.v;
        let hvy = self.sp_head_y.v;
        let rv = self.sp_recoil.v;

        let neck_sx = clamp(self.sp_neck_x.step(-hvx * 1.4, safe_dt, 1.0) * phys_str, -9.0, 9.0);
        let neck_sy = clamp(self.sp_neck_y.step(-hvy * 1.2 + breath_accel * 1.4, safe_dt, 1.0) * phys_str, -9.0, 10.0);
        let chest_sx = clamp(self.sp_chest_x.step(-hvx * 1.8 - rv * 0.9, safe_dt, 1.0) * phys_str, -16.0, 16.0);
        let chest_sy = clamp(self.sp_chest_y.step(breath_accel * 3.4 - rv * 1.2, safe_dt, 1.0) * phys_str, -16.0, 15.0);
        let abs_sx = clamp(self.sp_abs_x.step(-hvx * 1.2, safe_dt, 1.0) * phys_str, -16.0, 16.0);
        let abs_sy = clamp(self.sp_abs_y.step(breath_accel * 2.4 - rv * 0.8, safe_dt, 1.0) * phys_str, -16.0, 16.0);
        let arm_l_sx = clamp(self.sp_arm_l_soft_x.step(-self.sp_arm_l.v * 7.5, safe_dt, 1.0) * phys_str, -14.0, 14.0);
        let arm_l_sy = clamp(self.sp_arm_l_soft_y.step(breath_accel * 1.6, safe_dt, 1.0) * phys_str, -14.0, 14.0);
        let arm_r_sx = clamp(self.sp_arm_r_soft_x.step(-self.sp_arm_r.v * 7.5, safe_dt, 1.0) * phys_str, -14.0, 14.0);
        let arm_r_sy = clamp(self.sp_arm_r_soft_y.step(breath_accel * 1.6, safe_dt, 1.0) * phys_str, -14.0, 14.0);
        let pelvis_sx = clamp(self.sp_pelvis_x.step(-body_sway * 1.5, safe_dt, 1.0) * phys_str, -16.0, 16.0);
        let pelvis_sy = clamp(self.sp_pelvis_y.step(breath_accel * 1.4, safe_dt, 1.0) * phys_str, -15.0, 16.0);
        let thigh_sx = clamp(self.sp_thigh_x.step(-body_sway * 1.2, safe_dt, 1.0) * phys_str, -16.0, 16.0);
        let thigh_sy = clamp(self.sp_thigh_y.step(breath_accel * 1.1, safe_dt, 1.0) * phys_str, -15.0, 16.0);

        for ps in self.poke_springs.values_mut() {
            ps.sx.step(0.0, safe_dt, 1.0);
            ps.sy.step(0.0, safe_dt, 1.0);
        }

        // Eye glow pulse & error optic glitch
        let mut pulse = 1.0 + (self.time * self.cur_state.eye_pulse_speed * PI * 2.0).sin() * self.cur_state.eye_pulse_amp;
        let mut glitch_x = 0.0;
        if self.state_name == "responding" {
            pulse *= 0.88 + jaw_open * 0.42;
        } else if self.state_name == "error" {
            let g_wave = (self.time * 47.0).sin() * (self.time * 19.3).sin();
            if g_wave > 0.72 {
                pulse *= 0.35;
                glitch_x = (self.rng.f32() - 0.5) * 4.5;
            }
        }
        let sleepy_dim = 1.0 - self.sleepy_factor * 0.10;
        let eye_intensity = self.cur_state.eye_intensity * pulse * sleepy_dim * self.overrides.eye_glow;
        let eye_bloom = clamp(0.46 * eye_intensity, 0.0, 0.95);
        let eye_tint = self.cur_state.eye_color;

        let shake_x = if self.state_name == "error" {
            (self.time * 38.0).sin() * 5.0 * (-self.state_time * 1.3).exp() + recoil * 5.0 * phys_str
        } else {
            recoil * 3.2 * phys_str
        };

        let k_posture = 1.0 - (-5.5 * safe_dt).exp();
        let crouch_target = (if self.state_name == "thinking" { 6.0 } else { 0.0 })
            + self.sleepy_factor * 8.0
            - (if self.state_name == "done" { 5.0 } else { 0.0 });
        self.smooth_crouch = lerp(self.smooth_crouch, crouch_target, k_posture);

        let arm_lift_target = match self.state_name.as_str() {
            "done" => -3.5,
            "thinking" => 3.0,
            _ => 0.0,
        };
        self.smooth_arm_lift_y = lerp(self.smooth_arm_lift_y, arm_lift_target, k_posture);

        let fin_lift_target = match self.state_name.as_str() {
            "done" => -5.0,
            "waiting" => -3.5,
            _ => 0.0,
        };
        self.smooth_fin_lift_y = lerp(self.smooth_fin_lift_y, fin_lift_target, k_posture);

        let done_double_nod = if self.state_name == "done" && self.state_time < 1.05 {
            (self.state_time * PI * 3.8).sin() * 7.5 * (1.0 - self.state_time / 1.05)
        } else {
            0.0
        };
        let nod_target = match self.state_name.as_str() {
            "thinking" => 7.5 + self.breath_phase.sin() * 2.8,
            "working" => 3.0 + (self.time * 2.8).sin() * 3.2,
            "waiting" => -2.8 + (self.time * 1.2).sin() * 1.8,
            "responding" => (self.time * 4.8).sin() * 5.0 * jaw_open,
            "done" => -8.0 + done_double_nod,
            "sleeping" => 7.5 + ((self.time * 0.72).sin() * 0.5 + 0.5).powf(1.5) * 4.5,
            "drowsy" => 4.0 + (self.time * 0.85).sin() * 3.0,
            _ => audio_bass * 3.5,
        };
        self.smooth_nod_y = lerp(self.smooth_nod_y, nod_target, k_posture);

        let hip_sway_px = body_sway * 7.5 + head_x * 5.0 + shake_x * 0.35;
        let crouch_px = breath_signed * 2.2 + self.smooth_crouch;
        let torso_lean = body_sway * 0.011
            + head_x * 0.016
            + if self.state_name == "working" { (self.time * 2.6).sin() * 0.006 } else { 0.0 };

        let poke_vec = |id: &str| -> [f32; 4] {
            if let Some(ps) = self.poke_springs.get(id) {
                [
                    clamp(ps.sx.x * phys_str, -15.0, 15.0),
                    clamp(ps.sy.x * phys_str, -15.0, 15.0),
                    ps.frac_x,
                    ps.frac_y,
                ]
            } else {
                [0.0, 0.0, 0.5, 0.5]
            }
        };

        if let Some(p) = poses.get_mut("legs_base") {
            p.tx = 0.0;
            p.ty = 0.0;
            p.rot = 0.0;
            p.deform_params = [hip_sway_px, crouch_px, 0.0, 0.0];
            p.soft_jiggle = [pelvis_sx, pelvis_sy, thigh_sx, thigh_sy];
            p.soft_impulse = poke_vec("legs_base");
        }
        if let Some(p) = poses.get_mut("tail_back") {
            p.tx = hip_sway_px;
            p.ty = crouch_px;
            p.rot = tail_bend * 0.36;
            p.deform_params = [tail_bend * 1.15, self.tail_phase, 0.038 * self.cur_state.tail_wag_amp * phys_str, 0.0];
        }
        if let Some(p) = poses.get_mut("torso_base") {
            p.tx = hip_sway_px;
            p.ty = crouch_px;
            p.rot = 0.0;
            p.deform_params = [breath, torso_lean, chest_puff, 0.0];
            p.soft_jiggle = [chest_sx, chest_sy, abs_sx, abs_sy];
            p.pelvis_soft = [pelvis_sx, pelvis_sy];
            p.soft_impulse = poke_vec("torso_base");
        }

        let sockets = &self.manifest.rig_config.sockets;
        let ch = self.manifest.canvas.height;
        let [sh_lx, sh_ly] = eval_torso_deform(sockets.shoulder_left[0], sockets.shoulder_left[1], self.torso_bbox, self.torso_pivot, ch, breath, torso_lean, chest_puff);
        let [sh_rx, sh_ry] = eval_torso_deform(sockets.shoulder_right[0], sockets.shoulder_right[1], self.torso_bbox, self.torso_pivot, ch, breath, torso_lean, chest_puff);
        let [nk_x, nk_y] = eval_torso_deform(sockets.neck[0], sockets.neck[1], self.torso_bbox, self.torso_pivot, ch, breath, torso_lean, chest_puff);

        if let Some(p) = poses.get_mut("arm_left") {
            p.tx = sh_lx;
            p.ty = sh_ly + self.smooth_arm_lift_y;
            p.rot = arm_l_rot;
            p.deform_params = [self.sp_arm_l.v * 0.055 * phys_str, 0.0, 0.0, 0.0];
            p.soft_jiggle = [arm_l_sx, arm_l_sy, 0.0, 0.0];
            p.soft_impulse = poke_vec("arm_left");
        }
        if let Some(p) = poses.get_mut("arm_right") {
            p.tx = sh_rx;
            p.ty = sh_ry + self.smooth_arm_lift_y;
            p.rot = arm_r_rot;
            p.deform_params = [self.sp_arm_r.v * 0.055 * phys_str, 0.0, 0.0, 0.0];
            p.soft_jiggle = [arm_r_sx, arm_r_sy, 0.0, 0.0];
            p.soft_impulse = poke_vec("arm_right");
        }

        let parallax_x = head_x * 11.0;
        let parallax_y = head_y * 7.5;
        let head_tx = clamp(parallax_x * 0.38, -6.0, 6.0) + shake_x * 0.65;
        let head_ty = clamp(parallax_y * 0.36, -5.0, 5.0) + self.smooth_nod_y - recoil * 4.0 * phys_str;

        if let Some(p) = poses.get_mut("neck_collar") {
            p.tx = nk_x + shake_x * 0.2;
            p.ty = nk_y;
            p.rot = torso_lean * 0.35;
            p.deform_params = [head_tx, head_ty, head_tilt, 0.0];
            p.soft_jiggle = [neck_sx, neck_sy, 0.0, 0.0];
            p.soft_impulse = poke_vec("neck_collar");
        }
        if let Some(p) = poses.get_mut("head_base") {
            p.tx = head_tx;
            p.ty = head_ty;
            p.rot = head_tilt;
            p.blush = self.blush_factor;
        }
        if let Some(p) = poses.get_mut("dorsal_fin") {
            p.tx = -parallax_x * 0.24;
            p.ty = -parallax_y * 0.18 + self.smooth_fin_lift_y;
            p.rot = clamp(fin_lag, -0.12, 0.12);
        }

        let jaw_cfg = &self.manifest.rig_config.jaw_drop_px;
        if let Some(p) = poses.get_mut("mouth_inner") {
            p.tx = parallax_x * 0.04;
            p.ty = parallax_y * 0.04;
            p.sy = 1.0;
            p.deform_params = [jaw_open, jaw_cfg.mouth_inner, 0.0, 0.0];
        }
        if let Some(p) = poses.get_mut("jaw_lower") {
            p.tx = parallax_x * 0.04;
            p.ty = parallax_y * 0.04;
            p.rot = 0.0;
            p.deform_params = [jaw_open, jaw_cfg.jaw_lower, 0.0, 0.0];
        }

        for id in ["eye_sclera_l", "eye_sclera_r"] {
            if let Some(p) = poses.get_mut(id) {
                p.tx = parallax_x * 0.18;
                p.ty = parallax_y * 0.15;
            }
        }

        let iris_cfg = &self.manifest.rig_config.iris_travel_px;
        let iris_x = clamp(look_x * iris_cfg.x, iris_cfg.clamp_x[0], iris_cfg.clamp_x[1]) + glitch_x;
        let iris_y = clamp(look_y * iris_cfg.y, iris_cfg.clamp_y[0], iris_cfg.clamp_y[1]);
        let iris_scale = match self.state_name.as_str() {
            "error" => 0.93,
            "waiting" => 1.05,
            "done" => 1.04,
            "thinking" => 0.96,
            _ => 1.0,
        };
        for id in ["eye_iris_l", "eye_iris_r"] {
            if let Some(p) = poses.get_mut(id) {
                p.tx = iris_x;
                p.ty = iris_y;
                p.sx = iris_scale;
                p.sy = iris_scale;
                p.tint = eye_tint;
                p.intensity = eye_intensity;
                p.bloom = eye_bloom;
            }
        }

        let lid_slide_y = (1.0 - clamp(self.blink_value, 0.0, 1.0)) * self.manifest.rig_config.eyelid_slide_px;
        let lid_opacity = if self.blink_value > 0.015 { 1.0 } else { 0.0 };
        for id in ["eyelid_l", "eyelid_r"] {
            if let Some(p) = poses.get_mut(id) {
                p.tx = 0.0;
                p.ty = lid_slide_y;
                p.opacity = lid_opacity;
            }
        }

        let happy_brow = if self.state_name == "idle" { -happy_boost * 0.18 } else { 0.0 };
        let base_mood = self
            .overrides
            .brow
            .unwrap_or_else(|| self.cur_state.brow_angle + happy_brow + react_strength * self.reaction.brow_delta);
        let think_asym = if self.overrides.brow.is_none() && self.state_name == "thinking" { 0.24 } else { 0.0 };
        let asym = think_asym + react_strength * self.reaction.brow_asym;

        let brow_base_y = clamp(
            if self.overrides.brow.is_some() {
                base_mood * 7.0
            } else {
                self.cur_state.brow_offset_y * ch
            } + look_y * 2.0 - jaw_open * 2.0 + self.sleepy_factor * 1.5,
            -10.0,
            6.0,
        );
        if let Some(p) = poses.get_mut("brow_l") {
            p.tx = parallax_x * 0.30;
            p.ty = parallax_y * 0.25 + brow_base_y + asym * 6.5;
            p.rot = -(base_mood + asym) * 0.17;
        }
        if let Some(p) = poses.get_mut("brow_r") {
            p.tx = parallax_x * 0.30;
            p.ty = parallax_y * 0.25 + brow_base_y - asym * 3.5;
            p.rot = (base_mood - asym * 0.55) * 0.17;
        }

        let vfx_ctx = VfxContext {
            state: &self.state_name,
            overheat_tier: self.overheat_tier,
            overheat_scale: self.overheat_vfx_scale,
            sleepy: self.sleepy_factor,
            happiness: self.happiness,
        };
        self.vfx.update(safe_dt, &vfx_ctx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::embedded_manifest_json;

    fn make_rig() -> (RigController, HashMap<String, LayerPose>) {
        let manifest: Manifest =
            serde_json::from_str(embedded_manifest_json()).expect("valid embedded manifest");
        let mut poses = HashMap::new();
        for l in &manifest.layers {
            poses.insert(l.id.clone(), LayerPose::default());
        }
        (RigController::new(manifest), poses)
    }

    #[test]
    fn work_overheat_stops_when_returning_to_done_or_idle() {
        let (mut rig, mut poses) = make_rig();
        rig.set_state("working", false);
        rig.simulate_work_time(1860.0);
        rig.update(0.05, 0.05, None, &mut poses);
        assert_eq!(rig.overheat_tier, 2);

        // Transitioning to done/idle must immediately stop work overheat tier
        rig.set_state("done", false);
        assert_eq!(rig.overheat_tier, 0);
        rig.update(0.05, 0.05, None, &mut poses);
        assert_eq!(rig.overheat_tier, 0);

        rig.set_state("idle", false);
        assert_eq!(rig.overheat_tier, 0);
        for _ in 0..60 {
            rig.update(0.05, 0.05, None, &mut poses);
        }
        assert_eq!(rig.overheat_tier, 0);
        assert!(rig.vfx.is_empty(), "overheat particles must clear in idle");
    }

    #[test]
    fn body_overload_still_works_in_idle_and_error_is_tier3() {
        let (mut rig, mut poses) = make_rig();
        rig.set_state("idle", false);
        rig.overload = 80.0;
        rig.overload_hold_timer = 2.0;
        rig.update(0.05, 0.05, None, &mut poses);
        assert_eq!(rig.overheat_tier, 2);
        assert!((rig.overheat_vfx_scale - 0.5).abs() < 1e-4);

        rig.set_state("error", false);
        rig.update(0.05, 0.05, None, &mut poses);
        assert_eq!(rig.overheat_tier, 3);
    }

    #[test]
    fn idle_cools_work_time_and_resets_at_drowsy_threshold() {
        let (mut rig, _poses) = make_rig();
        rig.set_state("working", false);
        rig.simulate_work_time(700.0);
        rig.set_state("idle", false);

        rig.advance_wall_clock(60.0);
        assert!((rig.cumulative_work_sec - 580.0).abs() < 0.1);

        rig.advance_wall_clock(240.0);
        assert_eq!(rig.cumulative_work_sec, 0.0);
    }

    #[test]
    fn working_and_thinking_sfx_plays_once_per_turn_without_periodic_ticks() {
        let (mut rig, mut poses) = make_rig();
        rig.pending_sfx.clear();

        // Turn start: idle -> thinking plays once
        rig.set_state("thinking", false);
        assert_eq!(rig.pending_sfx.len(), 1);
        assert_eq!(rig.pending_sfx[0].event, "state_thinking");
        rig.pending_sfx.clear();

        // Mid-turn loops (thinking <-> working) stay silent, and sustained working emits zero work_tick
        rig.set_state("working", false);
        for _ in 0..100 {
            rig.update(0.05, 0.05, None, &mut poses);
        }
        rig.set_state("thinking", false);
        rig.set_state("working", false);
        assert!(
            rig.pending_sfx.is_empty(),
            "expected no repeated work/thinking SFX in same turn, got {:?}",
            rig.pending_sfx.iter().map(|c| c.event).collect::<Vec<_>>()
        );

        // Manual HUD clicks (force_effects = true) still preview immediately
        rig.set_state("working", true);
        assert_eq!(rig.pending_sfx.len(), 1);
        assert_eq!(rig.pending_sfx[0].event, "state_working");
        rig.pending_sfx.clear();

        // Finishing turn resets gate so next turn plays once again
        rig.set_state("done", false);
        rig.pending_sfx.clear();
        rig.set_state("thinking", false);
        assert_eq!(rig.pending_sfx.len(), 1);
        assert_eq!(rig.pending_sfx[0].event, "state_thinking");
    }
}
