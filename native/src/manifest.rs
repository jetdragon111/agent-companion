use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    pub character: String,
    #[serde(default = "default_variant")]
    pub default_variant: String,
    pub canvas: CanvasSize,
    #[serde(default)]
    pub rig_config: RigConfig,
    #[serde(default)]
    pub camera_presets: HashMap<String, CameraPreset>,
    #[serde(default)]
    pub states: HashMap<String, StateSpec>,
    #[serde(default)]
    pub hitboxes: Vec<HitboxSpec>,
    pub layers: Vec<LayerDef>,
}

fn default_variant() -> String {
    "standard".to_string()
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct CanvasSize {
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RigConfig {
    #[serde(default)]
    pub sockets: SocketsConfig,
    #[serde(default = "default_eyelid_slide")]
    pub eyelid_slide_px: f32,
    #[serde(default)]
    pub jaw_drop_px: JawDropConfig,
    #[serde(default)]
    pub iris_travel_px: IrisTravelConfig,
    #[serde(default)]
    pub blush: BlushConfig,
    #[serde(default)]
    pub soft_muscle: SoftMuscleConfig,
    #[serde(default)]
    pub hit_zone_splits: HitZoneSplits,
    #[serde(default)]
    pub zone_centers: HashMap<String, [f32; 2]>,
    #[serde(default)]
    pub vfx: VfxConfig,
}

fn default_eyelid_slide() -> f32 {
    -32.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketsConfig {
    #[serde(default = "default_sh_l")]
    pub shoulder_left: [f32; 2],
    #[serde(default = "default_sh_r")]
    pub shoulder_right: [f32; 2],
    #[serde(default = "default_neck")]
    pub neck: [f32; 2],
}
fn default_sh_l() -> [f32; 2] { [1226.0, 631.0] }
fn default_sh_r() -> [f32; 2] { [526.0, 631.0] }
fn default_neck() -> [f32; 2] { [876.0, 480.0] }
impl Default for SocketsConfig {
    fn default() -> Self {
        Self {
            shoulder_left: default_sh_l(),
            shoulder_right: default_sh_r(),
            neck: default_neck(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JawDropConfig {
    #[serde(default = "default_mouth_drop")]
    pub mouth_inner: f32,
    #[serde(default = "default_jaw_drop")]
    pub jaw_lower: f32,
}
fn default_mouth_drop() -> f32 { 22.0 }
fn default_jaw_drop() -> f32 { 32.0 }
impl Default for JawDropConfig {
    fn default() -> Self {
        Self { mouth_inner: 22.0, jaw_lower: 32.0 }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrisTravelConfig {
    #[serde(default = "default_iris_x")]
    pub x: f32,
    #[serde(default = "default_iris_y")]
    pub y: f32,
    #[serde(default = "default_clamp_x")]
    pub clamp_x: [f32; 2],
    #[serde(default = "default_clamp_y")]
    pub clamp_y: [f32; 2],
}
fn default_iris_x() -> f32 { 14.0 }
fn default_iris_y() -> f32 { 9.0 }
fn default_clamp_x() -> [f32; 2] { [-13.0, 13.0] }
fn default_clamp_y() -> [f32; 2] { [-7.0, 9.0] }
impl Default for IrisTravelConfig {
    fn default() -> Self {
        Self { x: 14.0, y: 9.0, clamp_x: [-13.0, 13.0], clamp_y: [-7.0, 9.0] }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlushConfig {
    #[serde(default = "default_blush_r")]
    pub right_center: [f32; 2],
    #[serde(default = "default_blush_l")]
    pub left_center: [f32; 2],
    #[serde(default = "default_blush_rad")]
    pub radius: [f32; 2],
    #[serde(default = "default_blush_mouth")]
    pub mouth_fade_y: [f32; 2],
}
fn default_blush_r() -> [f32; 2] { [784.0, 298.0] }
fn default_blush_l() -> [f32; 2] { [968.0, 298.0] }
fn default_blush_rad() -> [f32; 2] { [40.0, 21.0] }
fn default_blush_mouth() -> [f32; 2] { [324.0, 304.0] }
impl Default for BlushConfig {
    fn default() -> Self {
        Self {
            right_center: default_blush_r(),
            left_center: default_blush_l(),
            radius: default_blush_rad(),
            mouth_fade_y: default_blush_mouth(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftMuscleBound {
    pub min_norm_x: Option<f32>,
    pub max_norm_x: Option<f32>,
    pub min_norm_y: Option<f32>,
    pub max_norm_y: Option<f32>,
    pub min_px_x: Option<f32>,
    pub max_px_x: Option<f32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftMuscleConfig {
    #[serde(default = "default_lum")]
    pub lum_range: [f32; 2],
    #[serde(default = "default_steel")]
    pub cool_steel_range: [f32; 2],
    #[serde(default = "default_ink")]
    pub pure_ink_range: [f32; 2],
    #[serde(default = "default_sm_thresh")]
    pub threshold: f32,
    #[serde(default)]
    pub bounds: HashMap<String, SoftMuscleBound>,
}
fn default_lum() -> [f32; 2] { [78.0, 108.0] }
fn default_steel() -> [f32; 2] { [8.0, 14.0] }
fn default_ink() -> [f32; 2] { [14.0, 26.0] }
fn default_sm_thresh() -> f32 { 0.44 }
impl Default for SoftMuscleConfig {
    fn default() -> Self {
        Self {
            lum_range: default_lum(),
            cool_steel_range: default_steel(),
            pure_ink_range: default_ink(),
            threshold: default_sm_thresh(),
            bounds: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HitZoneSplits {
    #[serde(default = "default_arm_hand_y")]
    pub arm_hand_norm_y: f32,
    #[serde(default = "default_torso_chest_y")]
    pub torso_chest_norm_y: f32,
    #[serde(default = "default_torso_abs_y")]
    pub torso_abs_norm_y: f32,
    #[serde(default = "default_legs_pelvis_y")]
    pub legs_pelvis_norm_y: f32,
    #[serde(default = "default_legs_thighs_y")]
    pub legs_thighs_norm_y: f32,
}
fn default_arm_hand_y() -> f32 { 0.475 }
fn default_torso_chest_y() -> f32 { 0.405 }
fn default_torso_abs_y() -> f32 { 0.56 }
fn default_legs_pelvis_y() -> f32 { 0.655 }
fn default_legs_thighs_y() -> f32 { 0.765 }
impl Default for HitZoneSplits {
    fn default() -> Self {
        Self {
            arm_hand_norm_y: 0.475,
            torso_chest_norm_y: 0.405,
            torso_abs_norm_y: 0.56,
            legs_pelvis_norm_y: 0.655,
            legs_thighs_norm_y: 0.765,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfxConfig {
    #[serde(default = "def_head_vents")]
    pub head_crown_vents: Vec<[f32; 2]>,
    #[serde(default = "def_neck_vents")]
    pub neck_vents: Vec<[f32; 2]>,
    #[serde(default = "def_shoulder_vents")]
    pub shoulder_vents: Vec<[f32; 2]>,
    #[serde(default = "def_serratus_vents")]
    pub serratus_vents: Vec<[f32; 2]>,
    #[serde(default = "def_hip_vents")]
    pub hip_joint_vents: Vec<[f32; 2]>,
    #[serde(default = "def_mouth_vents")]
    pub mouth_vents: Vec<[f32; 2]>,
    #[serde(default = "def_done_aura")]
    pub done_aura: [f32; 4],
    #[serde(default = "def_happy_anchor")]
    pub happy_sparkle_anchor: [f32; 2],
    #[serde(default = "def_work_x")]
    pub working_data_center_x: f32,
    #[serde(default = "def_sleep_rect")]
    pub sleep_wisp_rect: [f32; 4],
}
fn def_head_vents() -> Vec<[f32; 2]> { vec![[876.0, 148.0], [785.0, 178.0], [967.0, 178.0]] }
fn def_neck_vents() -> Vec<[f32; 2]> { vec![[736.0, 310.0], [1016.0, 310.0], [706.0, 392.0], [1046.0, 392.0]] }
fn def_shoulder_vents() -> Vec<[f32; 2]> { vec![[590.0, 445.0], [1162.0, 445.0]] }
fn def_serratus_vents() -> Vec<[f32; 2]> { vec![[548.0, 945.0], [1204.0, 945.0]] }
fn def_hip_vents() -> Vec<[f32; 2]> { vec![[658.0, 1410.0], [1094.0, 1410.0]] }
fn def_mouth_vents() -> Vec<[f32; 2]> { vec![[876.0, 358.0], [828.0, 354.0], [924.0, 354.0]] }
fn def_done_aura() -> [f32; 4] { [876.0, 760.0, 740.0, 1020.0] }
fn def_happy_anchor() -> [f32; 2] { [876.0, 175.0] }
fn def_work_x() -> f32 { 876.0 }
fn def_sleep_rect() -> [f32; 4] { [940.0, 1060.0, 120.0, 185.0] }
impl Default for VfxConfig {
    fn default() -> Self {
        Self {
            head_crown_vents: def_head_vents(),
            neck_vents: def_neck_vents(),
            shoulder_vents: def_shoulder_vents(),
            serratus_vents: def_serratus_vents(),
            hip_joint_vents: def_hip_vents(),
            mouth_vents: def_mouth_vents(),
            done_aura: def_done_aura(),
            happy_sparkle_anchor: def_happy_anchor(),
            working_data_center_x: def_work_x(),
            sleep_wisp_rect: def_sleep_rect(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraPreset {
    pub label: String,
    pub center_x: f32,
    pub center_y: f32,
    pub zoom: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSpec {
    pub label: String,
    pub eye_color: [f32; 3],
    pub eye_intensity: f32,
    pub eye_pulse_speed: f32,
    pub eye_pulse_amp: f32,
    pub breath_speed: f32,
    pub breath_amp: f32,
    pub brow_angle: f32,
    pub brow_offset_y: f32,
    pub jaw_target: f32,
    pub tail_wag_speed: f32,
    pub tail_wag_amp: f32,
    pub head_tilt_bias: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HitboxSpec {
    pub zone: String,
    pub rect: [f32; 4],
    pub layer: String,
    pub material: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshSpec {
    #[serde(default = "default_mesh_dim")]
    pub cols: u32,
    #[serde(default = "default_mesh_dim")]
    pub rows: u32,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub soft_muscle: bool,
}
fn default_mesh_dim() -> u32 { 2 }
fn default_mode() -> String { "rigid".to_string() }
impl Default for MeshSpec {
    fn default() -> Self {
        Self { cols: 2, rows: 2, mode: "rigid".to_string(), soft_muscle: false }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct PhysicsSpec {
    pub stiffness: f32,
    pub damping: f32,
    pub mass: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerDef {
    pub id: String,
    pub file: String,
    pub parent: Option<String>,
    pub clip_mask: Option<String>,
    #[serde(default)]
    pub emissive: bool,
    pub z: i32,
    pub pivot: [f32; 2],
    pub bbox: [f32; 4],
    #[serde(default)]
    pub crop_rect: Option<[u32; 4]>,
    #[serde(default)]
    pub mesh: MeshSpec,
    #[serde(default)]
    pub parallax: f32,
    #[serde(default)]
    pub physics: Option<PhysicsSpec>,
}

/// Embedded tight-cropped staged assets from `dist/assets/characters/mecha_shark/` for zero-dependency single-binary portability.
pub fn embedded_manifest_json() -> &'static str {
    include_str!("../../dist/assets/characters/mecha_shark/manifest.json")
}

pub fn embedded_layer_png(id: &str) -> Option<&'static [u8]> {
    match id {
        "tail_back" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/tail_back.png")),
        "legs_base" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/legs_base.png")),
        "torso_base" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/torso_base.png")),
        "arm_left" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/arm_left.png")),
        "arm_right" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/arm_right.png")),
        "neck_collar" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/neck_collar.png")),
        "dorsal_fin" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/dorsal_fin.png")),
        "mouth_inner" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/mouth_inner.png")),
        "jaw_lower" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/jaw_lower.png")),
        "eye_sclera_l" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eye_sclera_l.png")),
        "eye_sclera_r" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eye_sclera_r.png")),
        "eye_iris_l" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eye_iris_l.png")),
        "eye_iris_r" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eye_iris_r.png")),
        "eyelid_l" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eyelid_l.png")),
        "eyelid_r" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/eyelid_r.png")),
        "head_base" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/head_base.png")),
        "brow_l" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/brow_l.png")),
        "brow_r" => Some(include_bytes!("../../dist/assets/characters/mecha_shark/layers/brow_r.png")),
        _ => None,
    }
}

pub fn embedded_tray_icon_png() -> &'static [u8] {
    include_bytes!("../../src-tauri/icons/32x32.png")
}
