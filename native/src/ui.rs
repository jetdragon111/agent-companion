//! `egui` overlay UI implementing the character-agnostic **Studio Graphite** design system
//! (`UI_GUIDELINES.md`) with 1:1 visual and functional parity against `viewer/index.html` + `style.css`.
//!
//! Features:
//! - High-opacity matte Studio Graphite surfaces, surface elevation over borders, zero neon glow.
//! - 100% font-independent DPI-crisp vector icons via `egui::Painter`.
//! - Crisp Windows TrueType hinted typography (`Segoe UI` / `Malgun Gothic` + Semibold weights).
//! - Frequency-first HUD hierarchy: Header (Character & Live State) -> Unified Audio Block ->
//!   Camera (Segmented + Toggle Switches) -> Character Skin -> Unified Grouped Utility Accordion Card
//!   (3x3 State Grid, Backdrop & Performance, Companion Tests, Manual Rig Overrides, Controls) ->
//!   Pinned Footer (`EN | 한국어` + Ghost `Quit App`).

use crate::rig::RigController;
use crate::sfx::SfxMode;
use crate::skins::ExternalSkin;
use egui::{
    Align, Align2, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, FontId, Id,
    Layout, Margin, Order, Pos2, Rect, Response, Sense, Shape, Stroke, StrokeKind, Ui, Vec2,
};
use std::collections::HashMap;
use std::f32::consts::TAU;
use std::ops::RangeInclusive;
use std::sync::Arc;
use std::time::Instant;

const MAX_STACK_BUBBLES: usize = 3;

// ---------------------------------------------------------------------------
// Studio Graphite Design Tokens (exact match to UI_GUIDELINES.md & style.css)
// ---------------------------------------------------------------------------

#[inline]
pub fn bg_panel() -> Color32 { Color32::from_rgba_unmultiplied(18, 20, 24, 240) }
#[inline]
pub fn bg_bubble() -> Color32 { Color32::from_rgba_unmultiplied(22, 25, 32, 240) }
pub const SURFACE_TRACK: Color32 = Color32::from_rgb(18, 20, 25);
pub const SURFACE_CARD: Color32 = Color32::from_rgb(28, 31, 38);
pub const SURFACE_ELEVATED: Color32 = Color32::from_rgb(42, 47, 58);
pub const SURFACE_HOVER: Color32 = Color32::from_rgb(36, 40, 51);
#[inline]
pub fn border_panel() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 31) }
#[inline]
pub fn border_subtle() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 18) }
pub const TEXT_PRIMARY: Color32 = Color32::from_rgb(242, 244, 248);
pub const TEXT_SECONDARY: Color32 = Color32::from_rgb(154, 162, 177);
pub const TEXT_MUTED: Color32 = Color32::from_rgb(100, 107, 122);
pub const ACCENT_ACTIVE: Color32 = Color32::from_rgb(79, 139, 255);
pub const ACCENT_HOVER: Color32 = Color32::from_rgb(107, 160, 255);
pub const ACCENT_THUMB: Color32 = Color32::from_rgb(248, 250, 252);
pub const ACCENT_DANGER: Color32 = Color32::from_rgb(239, 68, 68);

/// Semantic status colors (flat 7px dots & speech/status bubble left accent bars).
pub fn semantic_state_color(key: &str) -> Color32 {
    match key {
        "idle" => Color32::from_rgb(154, 162, 177),
        "drowsy" => Color32::from_rgb(96, 165, 250),
        "sleeping" => Color32::from_rgb(99, 102, 241),
        "thinking" => Color32::from_rgb(167, 139, 250),
        "working" => Color32::from_rgb(245, 158, 11),
        "waiting" => Color32::from_rgb(234, 179, 8),
        "responding" => Color32::from_rgb(56, 189, 248),
        "done" => Color32::from_rgb(34, 197, 94),
        "error" => Color32::from_rgb(239, 68, 68),
        _ => ACCENT_ACTIVE,
    }
}

#[inline]
fn with_opacity(c: Color32, factor: f32) -> Color32 {
    let [r, g, b, a] = c.to_srgba_unmultiplied();
    Color32::from_rgba_unmultiplied(r, g, b, ((a as f32) * factor).round().clamp(0.0, 255.0) as u8)
}

/// Format raw folder/slug identifiers cleanly for display (`mecha_shark` -> `Mecha-Shark`, `standard` -> `Standard`).
fn format_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "Companion".to_string();
    }
    if trimmed.eq_ignore_ascii_case("mecha_shark") || trimmed.eq_ignore_ascii_case("mecha-shark") {
        return "Mecha-Shark".to_string();
    }
    let has_upper = trimmed.chars().any(|c| c.is_ascii_uppercase());
    if has_upper && !trimmed.contains('_') {
        return trimmed.to_string();
    }
    trimmed
        .split(['_', '-'])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn localized_state_label(key: &str, ko: bool) -> &'static str {
    if ko {
        match key {
            "idle" => "대기",
            "drowsy" => "졸림",
            "sleeping" => "수면",
            "thinking" => "생각 중",
            "working" => "작업 중",
            "waiting" => "확인 대기",
            "responding" => "응답 중",
            "done" => "완료",
            "error" => "오류",
            _ => "대기",
        }
    } else {
        match key {
            "idle" => "Idle",
            "drowsy" => "Drowsy",
            "sleeping" => "Sleeping",
            "thinking" => "Thinking",
            "working" => "Working",
            "waiting" => "Waiting",
            "responding" => "Responding",
            "done" => "Done",
            "error" => "Error",
            _ => "Idle",
        }
    }
}

// ---------------------------------------------------------------------------
// Speech & Status Bubble Manager
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct BubbleEntry {
    pub full_text: String,
    pub accent: Color32,
    pub is_status: bool,
    pub is_waiting: bool,
    pub created_at: Instant,
    pub duration_sec: f32,
    pub revealed_chars: usize,
    pub total_chars: usize,
}

#[derive(Debug, Clone)]
struct QueuedBubble {
    fire_at: Instant,
    text: String,
    accent: Color32,
    duration_sec: f32,
}

pub struct BubbleManager {
    pub active: Vec<BubbleEntry>,
    queued: Vec<QueuedBubble>,
    recent_heads: HashMap<String, Instant>,
    last_batch_sig: String,
    last_batch_at: Option<Instant>,
}

impl Default for BubbleManager {
    fn default() -> Self {
        Self {
            active: Vec::new(),
            queued: Vec::new(),
            recent_heads: HashMap::new(),
            last_batch_sig: String::new(),
            last_batch_at: None,
        }
    }
}

fn norm_head(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).take(22).collect()
}

impl BubbleManager {
    pub fn has_visible(&self) -> bool {
        !self.active.is_empty() || !self.queued.is_empty()
    }

    pub fn clear_status(&mut self) {
        self.active.retain(|b| !b.is_status && !b.is_waiting);
    }

    pub fn clear_dedup(&mut self) {
        self.last_batch_sig.clear();
        self.last_batch_at = None;
        self.recent_heads.clear();
    }

    pub fn push_single(
        &mut self,
        text: &str,
        accent: Color32,
        is_status: bool,
        is_waiting: bool,
        duration_sec: f32,
    ) {
        let clean = text.trim();
        if clean.is_empty() {
            return;
        }
        let now = Instant::now();
        if is_status {
            if let Some(existing) = self.active.iter_mut().find(|b| b.is_status) {
                existing.full_text = clean.to_string();
                existing.accent = accent;
                existing.created_at = now;
                existing.duration_sec = duration_sec;
                existing.total_chars = clean.chars().count();
                existing.revealed_chars = existing.total_chars;
                return;
            }
            self.clear_status();
        } else if is_waiting {
            if let Some(existing) = self
                .active
                .iter_mut()
                .find(|b| b.is_waiting && b.full_text == clean)
            {
                existing.created_at = now;
                existing.duration_sec = duration_sec;
                return;
            }
            self.clear_status();
        } else {
            self.clear_status();
            while self.active.len() >= MAX_STACK_BUBBLES {
                self.active.remove(0);
            }
        }

        let total_chars = clean.chars().count();
        self.active.push(BubbleEntry {
            full_text: clean.to_string(),
            accent,
            is_status,
            is_waiting,
            created_at: now,
            duration_sec,
            revealed_chars: if is_status { total_chars } else { 0 },
            total_chars,
        });
    }

    pub fn push_sequence(&mut self, items: &[String], accent: Color32, is_status: bool) {
        let list: Vec<String> = items
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(MAX_STACK_BUBBLES)
            .collect();
        if list.is_empty() {
            return;
        }
        if is_status {
            self.push_single(&list[0], accent, true, false, 3.2);
            return;
        }

        let now = Instant::now();
        let sig = list.join("\n");
        if sig == self.last_batch_sig
            && self
                .last_batch_at
                .map(|t| now.duration_since(t).as_secs_f32() < 60.0)
                .unwrap_or(false)
        {
            return;
        }

        self.recent_heads
            .retain(|_, ts| now.duration_since(*ts).as_secs_f32() <= 90.0);
        let filtered: Vec<String> = list
            .iter()
            .filter(|s| {
                let h = norm_head(s);
                h.chars().count() < 8 || !self.recent_heads.contains_key(&h)
            })
            .cloned()
            .collect();

        self.last_batch_sig = sig;
        self.last_batch_at = Some(now);
        if filtered.is_empty() {
            return;
        }
        for s in &filtered {
            let h = norm_head(s);
            if h.chars().count() >= 8 {
                self.recent_heads.insert(h, now);
            }
        }

        if filtered.len() == list.len() {
            self.queued.clear();
        }
        self.clear_status();

        for (idx, sentence) in filtered.iter().enumerate() {
            let dur = 7.0 + (filtered.len() - 1 - idx) as f32 * 0.9;
            if idx == 0 {
                self.push_single(sentence, accent, false, false, dur);
            } else {
                self.queued.push(QueuedBubble {
                    fire_at: now + std::time::Duration::from_millis((idx as u64) * 1200),
                    text: sentence.clone(),
                    accent,
                    duration_sec: dur,
                });
            }
        }
    }

    pub fn tick(&mut self) {
        let now = Instant::now();
        let mut ready = Vec::new();
        self.queued.retain(|q| {
            if now >= q.fire_at {
                ready.push(q.clone());
                false
            } else {
                true
            }
        });
        for q in ready {
            self.push_single(&q.text, q.accent, false, false, q.duration_sec);
        }

        for b in &mut self.active {
            if !b.is_status && b.revealed_chars < b.total_chars {
                let elapsed = now.duration_since(b.created_at).as_secs_f32();
                let step = (b.total_chars / 26).max(1);
                let steps = (elapsed / 0.022) as usize;
                b.revealed_chars = (steps * step).min(b.total_chars);
            }
        }
        self.active
            .retain(|b| now.duration_since(b.created_at).as_secs_f32() < b.duration_sec);
    }
}

// ---------------------------------------------------------------------------
// Actions & UI State
// ---------------------------------------------------------------------------

pub enum UiAction {
    SetLang(String),
    SetState(String, bool),
    TriggerBlink,
    SetVariant(String),
    ReloadSkins,
    OpenSkinsFolder,
    SetCamera(String),
    ResetView,
    TogglePanView,
    ToggleMoveUnlocked,
    SetSfxMode(SfxMode),
    SetSfxVolume(f32),
    SetBackdrop(String),
    SetFpsCap(u32),
    TestBubble,
    ToggleHeat(u8),
    AutoResetOverrides,
    SetSuitFinish(f32, f32),
    StartWindowDrag,
    StartResizeSe,
    QuitApp,
}

pub struct UiState {
    pub lang: String,
    pub hud_open: bool,
    pub move_unlocked: bool,
    pub pan_view_mode: bool,
    pub status_detail: String,
    pub fps_display: u32,
    pub current_cam: String,
    pub current_variant: String,
    pub sfx_mode: SfxMode,
    pub sfx_volume: f32,
    pub last_active_sfx_mode: SfxMode,
    pub last_nonzero_volume: f32,
    pub target_fps: u32,
    pub backdrop: String,
    pub suit_smooth: f32,
    pub suit_pattern: f32,
    pub bubbles: BubbleManager,
    pub interactive_rects: Vec<Rect>,
    open_state_debug: bool,
    open_display_perf: bool,
    open_tests: bool,
    open_manual_rig: bool,
    open_controls: bool,
}

impl Default for UiState {
    fn default() -> Self {
        Self {
            lang: "en".to_string(),
            hud_open: false,
            move_unlocked: false,
            pan_view_mode: false,
            status_detail: String::new(),
            fps_display: 60,
            current_cam: "upper".to_string(),
            current_variant: "standard".to_string(),
            sfx_mode: SfxMode::Alerts,
            sfx_volume: 0.55,
            last_active_sfx_mode: SfxMode::Alerts,
            last_nonzero_volume: 0.55,
            target_fps: 60,
            backdrop: "transparent".to_string(),
            suit_smooth: 0.78,
            suit_pattern: 0.65,
            bubbles: BubbleManager::default(),
            interactive_rects: Vec::new(),
            open_state_debug: false,
            open_display_perf: false,
            open_tests: false,
            open_manual_rig: false,
            open_controls: false,
        }
    }
}

fn semibold_family() -> FontFamily {
    FontFamily::Name(Arc::from("semibold"))
}

#[inline]
fn snap_pos(ui: &Ui, p: Pos2) -> Pos2 {
    let ppp = ui.ctx().pixels_per_point();
    Pos2::new((p.x * ppp).round() / ppp, (p.y * ppp).round() / ppp)
}

/// Configure Studio Graphite visuals and crisp hinted Windows TrueType font stack.
pub fn configure_egui_style_and_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    #[cfg(windows)]
    {
        let crisp_tweak = egui::epaint::text::FontTweak {
            hinting: Some(true),
            hinting_target: egui::epaint::text::HintingTarget::Smooth(
                egui::epaint::text::SmoothHinting {
                    light: false,
                    symmetric_rendering: false,
                    preserve_linear_metrics: false,
                },
            ),
            subpixel_binning: Some(false),
            ..Default::default()
        };

        let mut prop_idx = 0usize;
        if let Ok(bytes) = std::fs::read("C:\\Windows\\Fonts\\segoeui.ttf") {
            fonts.font_data.insert(
                "segoe_ui".to_string(),
                Arc::new(FontData::from_owned(bytes).tweak(crisp_tweak.clone())),
            );
            fonts
                .families
                .entry(FontFamily::Proportional)
                .or_default()
                .insert(prop_idx, "segoe_ui".to_string());
            prop_idx += 1;
        }
        let mut korean_reg_loaded = false;
        for path in [
            "C:\\Windows\\Fonts\\malgun.ttf",
            "C:\\Windows\\Fonts\\malgunsl.ttf",
            "C:\\Windows\\Fonts\\gulim.ttc",
        ] {
            if let Ok(bytes) = std::fs::read(path) {
                fonts.font_data.insert(
                    "korean_ui".to_string(),
                    Arc::new(FontData::from_owned(bytes).tweak(crisp_tweak.clone())),
                );
                fonts
                    .families
                    .entry(FontFamily::Proportional)
                    .or_default()
                    .insert(prop_idx, "korean_ui".to_string());
                fonts
                    .families
                    .entry(FontFamily::Monospace)
                    .or_default()
                    .push("korean_ui".to_string());
                korean_reg_loaded = true;
                break;
            }
        }

        let mut sb_chain: Vec<String> = Vec::new();
        if let Ok(bytes) = std::fs::read("C:\\Windows\\Fonts\\seguisb.ttf") {
            fonts.font_data.insert(
                "segoe_sb".to_string(),
                Arc::new(FontData::from_owned(bytes).tweak(crisp_tweak.clone())),
            );
            sb_chain.push("segoe_sb".to_string());
        } else if fonts.font_data.contains_key("segoe_ui") {
            sb_chain.push("segoe_ui".to_string());
        }
        if let Ok(bytes) = std::fs::read("C:\\Windows\\Fonts\\malgunbd.ttf") {
            fonts.font_data.insert(
                "korean_bd".to_string(),
                Arc::new(FontData::from_owned(bytes).tweak(crisp_tweak.clone())),
            );
            sb_chain.push("korean_bd".to_string());
        } else if korean_reg_loaded {
            sb_chain.push("korean_ui".to_string());
        }
        if let Some(prop) = fonts.families.get(&FontFamily::Proportional).cloned() {
            for f in prop {
                if !sb_chain.contains(&f) {
                    sb_chain.push(f);
                }
            }
        }
        fonts.families.insert(semibold_family(), sb_chain);

        if let Ok(bytes) = std::fs::read("C:\\Windows\\Fonts\\consola.ttf") {
            fonts.font_data.insert(
                "consolas".to_string(),
                Arc::new(FontData::from_owned(bytes).tweak(crisp_tweak)),
            );
            fonts
                .families
                .entry(FontFamily::Monospace)
                .or_default()
                .insert(0, "consolas".to_string());
        }
    }
    #[cfg(not(windows))]
    {
        let prop = fonts
            .families
            .get(&FontFamily::Proportional)
            .cloned()
            .unwrap_or_default();
        fonts.families.insert(semibold_family(), prop);
    }
    ctx.set_fonts(fonts);

    ctx.set_theme(egui::Theme::Dark);
    let mut style = (*ctx.style_of(egui::Theme::Dark)).clone();
    style.spacing.item_spacing = Vec2::new(6.0, 6.0);
    style.spacing.scroll = egui::style::ScrollStyle {
        floating: true,
        bar_width: 5.0,
        handle_min_length: 24.0,
        bar_inner_margin: 3.0,
        bar_outer_margin: 2.0,
        ..egui::style::ScrollStyle::solid()
    };

    let mut visuals = egui::Visuals::dark();
    visuals.text_options.font_hinting = true;
    visuals.text_options.subpixel_binning = false;
    visuals.text_options.color_transfer_function =
        egui::epaint::FontColorTransferFunction::Gamma(0.72);
    visuals.window_fill = bg_panel();
    visuals.panel_fill = bg_panel();
    visuals.window_stroke = Stroke::new(1.0, border_panel());
    visuals.window_corner_radius = CornerRadius::same(14);
    visuals.extreme_bg_color = SURFACE_TRACK;
    visuals.override_text_color = Some(TEXT_PRIMARY);
    visuals.widgets.noninteractive.bg_fill = SURFACE_CARD;
    visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0, TEXT_SECONDARY);
    visuals.widgets.inactive.bg_fill = SURFACE_ELEVATED;
    visuals.widgets.inactive.weak_bg_fill = SURFACE_ELEVATED;
    visuals.widgets.inactive.fg_stroke = Stroke::new(1.0, TEXT_PRIMARY);
    visuals.widgets.hovered.bg_fill = SURFACE_HOVER;
    visuals.widgets.hovered.fg_stroke = Stroke::new(1.0, TEXT_PRIMARY);
    visuals.widgets.active.bg_fill = ACCENT_ACTIVE;
    visuals.widgets.active.fg_stroke = Stroke::new(1.0, TEXT_PRIMARY);
    visuals.selection.bg_fill = ACCENT_ACTIVE;
    visuals.selection.stroke = Stroke::new(1.0, ACCENT_HOVER);
    style.visuals = visuals;
    ctx.set_style_of(egui::Theme::Dark, style);
}

// ---------------------------------------------------------------------------
// Vector Icon Painters (100% font-independent, crisp at any DPI)
// ---------------------------------------------------------------------------

fn paint_gear_icon(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    let ring_r = radius * 0.48;
    let ring_stroke = (radius * 0.23).max(1.6);
    painter.circle_stroke(center, ring_r, Stroke::new(ring_stroke, color));

    let inner_r = radius * 0.56;
    let outer_r = radius * 0.94;
    let half_w_in = radius * 0.16;
    let half_w_out = radius * 0.12;

    for i in 0..8 {
        let ang = (i as f32) * (TAU / 8.0);
        let dir = Vec2::new(ang.cos(), ang.sin());
        let perp = Vec2::new(-dir.y, dir.x);
        let pts = vec![
            center + dir * inner_r - perp * half_w_in,
            center + dir * outer_r - perp * half_w_out,
            center + dir * outer_r + perp * half_w_out,
            center + dir * inner_r + perp * half_w_in,
        ];
        painter.add(Shape::convex_polygon(pts, color, Stroke::NONE));
    }
}

fn paint_speaker_icon(painter: &egui::Painter, center: Pos2, muted: bool, color: Color32) {
    let stroke = Stroke::new(1.5, color);
    // Speaker body polygon (left side)
    let body = vec![
        Pos2::new(center.x - 6.2, center.y - 2.2),
        Pos2::new(center.x - 3.4, center.y - 2.2),
        Pos2::new(center.x - 0.5, center.y - 4.8),
        Pos2::new(center.x - 0.5, center.y + 4.8),
        Pos2::new(center.x - 3.4, center.y + 2.2),
        Pos2::new(center.x - 6.2, center.y + 2.2),
    ];
    painter.add(Shape::convex_polygon(body, color, Stroke::NONE));

    if muted {
        // Crisp X mark on the right
        let x0 = center.x + 2.0;
        let x1 = center.x + 6.2;
        let y0 = center.y - 2.1;
        let y1 = center.y + 2.1;
        painter.line_segment([Pos2::new(x0, y0), Pos2::new(x1, y1)], stroke);
        painter.line_segment([Pos2::new(x1, y0), Pos2::new(x0, y1)], stroke);
    } else {
        // Two clean sound wave arcs
        let arc_origin = Pos2::new(center.x + 0.5, center.y);
        for (rad, span) in [(3.0_f32, 0.72_f32), (5.4_f32, 0.85_f32)] {
            let steps = 8usize;
            let mut pts = Vec::with_capacity(steps + 1);
            for i in 0..=steps {
                let a = -span + (2.0 * span) * (i as f32 / steps as f32);
                pts.push(arc_origin + Vec2::new(a.cos(), a.sin()) * rad);
            }
            painter.add(Shape::line(pts, Stroke::new(1.4, color)));
        }
    }
}

fn paint_refresh_icon(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    let steps = 18usize;
    let start_ang = 35.0_f32.to_radians();
    let sweep = 275.0_f32.to_radians();
    let end_ang = start_ang + sweep;
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let a = start_ang + (i as f32 / steps as f32) * sweep;
        pts.push(center + Vec2::new(a.cos(), a.sin()) * radius);
    }
    painter.add(Shape::line(pts, Stroke::new(1.45, color)));

    let tip = center + Vec2::new(end_ang.cos(), end_ang.sin()) * radius;
    let tangent = Vec2::new(-end_ang.sin(), end_ang.cos());
    let radial = Vec2::new(end_ang.cos(), end_ang.sin());
    let arrow = vec![
        tip + tangent * (radius * 0.34),
        tip - tangent * (radius * 0.42) + radial * (radius * 0.42),
        tip - tangent * (radius * 0.42) - radial * (radius * 0.40),
    ];
    painter.add(Shape::convex_polygon(arrow, color, Stroke::NONE));
}

fn paint_reset_icon(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    // Counter-clockwise arc ending at top-left
    let steps = 16usize;
    let start_ang = 145.0_f32.to_radians();
    let sweep = -270.0_f32.to_radians();
    let end_ang = start_ang + sweep;
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let a = start_ang + (i as f32 / steps as f32) * sweep;
        pts.push(center + Vec2::new(a.cos(), a.sin()) * radius);
    }
    painter.add(Shape::line(pts, Stroke::new(1.4, color)));

    let tip = center + Vec2::new(end_ang.cos(), end_ang.sin()) * radius;
    let tangent = Vec2::new(end_ang.sin(), -end_ang.cos()); // CCW tangent
    let radial = Vec2::new(end_ang.cos(), end_ang.sin());
    let arrow = vec![
        tip + tangent * (radius * 0.34),
        tip - tangent * (radius * 0.42) + radial * (radius * 0.42),
        tip - tangent * (radius * 0.42) - radial * (radius * 0.40),
    ];
    painter.add(Shape::convex_polygon(arrow, color, Stroke::NONE));
}

fn paint_folder_icon(painter: &egui::Painter, center: Pos2, color: Color32) {
    let s = Stroke::new(1.4, color);
    let l = center.x - 5.5;
    let r = center.x + 5.5;
    let t = center.y - 4.2;
    let b = center.y + 4.4;
    let tab_x = center.x - 1.2;
    let tab_y = center.y - 2.3;
    let pts = vec![
        Pos2::new(l, b),
        Pos2::new(l, t),
        Pos2::new(tab_x - 1.2, t),
        Pos2::new(tab_x, tab_y),
        Pos2::new(r, tab_y),
        Pos2::new(r, b),
        Pos2::new(l, b),
    ];
    painter.add(Shape::line(pts, s));
}

fn paint_chevron_stroke(painter: &egui::Painter, center: Pos2, size: f32, open: bool, color: Color32) {
    let stroke = Stroke::new(1.6, color);
    let h = size * 0.48;
    let w = size * 0.34;
    let pts = if open {
        vec![
            Pos2::new(center.x - h, center.y - w * 0.7),
            Pos2::new(center.x, center.y + w * 0.9),
            Pos2::new(center.x + h, center.y - w * 0.7),
        ]
    } else {
        vec![
            Pos2::new(center.x - w * 0.7, center.y - h),
            Pos2::new(center.x + w * 0.9, center.y),
            Pos2::new(center.x - w * 0.7, center.y + h),
        ]
    };
    painter.add(Shape::line(pts, stroke));
}

fn paint_play_icon(painter: &egui::Painter, center: Pos2, size: f32, color: Color32) {
    let pts = vec![
        Pos2::new(center.x - size * 0.38, center.y - size * 0.50),
        Pos2::new(center.x + size * 0.52, center.y),
        Pos2::new(center.x - size * 0.38, center.y + size * 0.50),
    ];
    painter.add(Shape::convex_polygon(pts, color, Stroke::NONE));
}

fn paint_flat_dot(painter: &egui::Painter, center: Pos2, color: Color32) {
    // Crisp flat 7px diameter solid dot (zero glow / bloom per UI_GUIDELINES.md)
    painter.circle_filled(center, 3.5, color);
}

// ---------------------------------------------------------------------------
// Studio Graphite Reusable Components (Section 5 of UI_GUIDELINES.md)
// ---------------------------------------------------------------------------

fn section_header_label(ui: &mut Ui, title: &str, ko: bool) {
    let label = if ko {
        title.to_string()
    } else {
        title.to_uppercase()
    };
    ui.label(
        egui::RichText::new(label)
            .font(FontId::new(11.0, semibold_family()))
            .color(TEXT_SECONDARY),
    );
}

fn hairline_divider(ui: &mut Ui) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 1.0), Sense::hover());
    ui.painter()
        .rect_filled(rect, CornerRadius::ZERO, border_subtle());
}

/// 5.5 Ghost button (borderless transparent idle -> surface_hover on hover, radius 7px).
fn ghost_text_btn(ui: &mut Ui, label: &str, tooltip: Option<&str>, danger: bool) -> Response {
    let font = FontId::new(11.5, semibold_family());
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font, TEXT_SECONDARY);
    let desired = Vec2::new((galley.size().x + 14.0).max(32.0), 26.0);
    let (rect, resp) = ui.allocate_exact_size(desired, Sense::click());
    let hovered = resp.hovered();

    let (fill, text_col) = if danger {
        if hovered {
            (with_opacity(ACCENT_DANGER, 0.16), ACCENT_DANGER)
        } else {
            (Color32::TRANSPARENT, TEXT_SECONDARY)
        }
    } else if hovered {
        (SURFACE_HOVER, TEXT_PRIMARY)
    } else {
        (Color32::TRANSPARENT, TEXT_SECONDARY)
    };

    if fill != Color32::TRANSPARENT {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(7), fill);
    }
    let pos = snap_pos(
        ui,
        Pos2::new(
            rect.center().x - galley.rect.center().x,
            rect.center().y - galley.rect.center().y,
        ),
    );
    ui.painter().galley(pos, galley, text_col);
    let resp = resp.on_hover_cursor(egui::CursorIcon::PointingHand);
    if let Some(tip) = tooltip {
        resp.on_hover_text(tip)
    } else {
        resp
    }
}

/// 5.5 Ghost icon-only button (`26x26` / `28x28`, borderless idle -> surface_hover).
fn ghost_icon_btn(
    ui: &mut Ui,
    size: Vec2,
    tooltip: &str,
    paint_icon: impl FnOnce(&egui::Painter, Pos2, Color32),
) -> Response {
    let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
    let hovered = resp.hovered();
    if hovered {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(7), SURFACE_HOVER);
    }
    let col = if hovered { TEXT_PRIMARY } else { TEXT_SECONDARY };
    paint_icon(ui.painter(), rect.center(), col);
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(tooltip)
}

/// 5.5 Ghost button with leading reset icon + text.
fn ghost_reset_btn(ui: &mut Ui, label: &str, tooltip: &str) -> Response {
    let font = FontId::new(11.5, semibold_family());
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font, TEXT_SECONDARY);
    let icon_w = 12.0;
    let gap = 5.0;
    let desired = Vec2::new(galley.size().x + icon_w + gap + 14.0, 26.0);
    let (rect, resp) = ui.allocate_exact_size(desired, Sense::click());
    let hovered = resp.hovered();
    if hovered {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(7), SURFACE_HOVER);
    }
    let col = if hovered { TEXT_PRIMARY } else { TEXT_SECONDARY };
    let total_w = icon_w + gap + galley.size().x;
    let start_x = rect.center().x - total_w * 0.5;
    paint_reset_icon(
        ui.painter(),
        Pos2::new(start_x + icon_w * 0.5, rect.center().y),
        4.6,
        col,
    );
    let text_pos = snap_pos(
        ui,
        Pos2::new(
            start_x + icon_w + gap - galley.rect.min.x,
            rect.center().y - galley.rect.center().y,
        ),
    );
    ui.painter().galley(text_pos, galley, col);
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(tooltip)
}

/// 5.2 Segmented Control (recessed `surface_track` radius 10px, active pill `surface_elevated` radius 7px).
fn segmented_control(
    ui: &mut Ui,
    options: &[&str],
    selected_idx: usize,
    height: f32,
    font_size: f32,
) -> Option<usize> {
    if options.is_empty() {
        return None;
    }
    let avail_w = ui.available_width();
    let pad = 3.0;
    let gap = 3.0;
    let outer_h = height + pad * 2.0;
    let (outer_rect, _) = ui.allocate_exact_size(Vec2::new(avail_w, outer_h), Sense::hover());
    ui.painter()
        .rect_filled(outer_rect, CornerRadius::same(10), SURFACE_TRACK);

    let inner_w = (avail_w - pad * 2.0).max(40.0);
    let n = options.len() as f32;
    let seg_w = ((inner_w - gap * (n - 1.0)) / n).max(20.0);
    let mut clicked = None;

    for (i, label) in options.iter().enumerate() {
        let x0 = outer_rect.min.x + pad + (i as f32) * (seg_w + gap);
        let seg_rect = Rect::from_min_size(
            Pos2::new(x0, outer_rect.min.y + pad),
            Vec2::new(seg_w, height),
        );
        let resp = ui.interact(
            seg_rect,
            ui.scope_id().with(("seg", outer_rect.min.y as i32, i)),
            Sense::click(),
        );
        let active = i == selected_idx;
        let hovered = resp.hovered();

        if active {
            ui.painter()
                .rect_filled(seg_rect, CornerRadius::same(7), SURFACE_ELEVATED);
        } else if hovered {
            ui.painter()
                .rect_filled(seg_rect, CornerRadius::same(7), SURFACE_HOVER);
        }

        let text_col = if active || hovered {
            TEXT_PRIMARY
        } else {
            TEXT_SECONDARY
        };
        let font = FontId::new(
            font_size,
            if active {
                semibold_family()
            } else {
                FontFamily::Proportional
            },
        );
        let galley = ui
            .painter()
            .layout_no_wrap((*label).to_string(), font, text_col);
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                seg_rect.center().x - galley.rect.center().x,
                seg_rect.center().y - galley.rect.center().y,
            ),
        );
        ui.painter().galley(text_pos, galley, text_col);

        if resp
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .clicked()
        {
            clicked = Some(i);
        }
    }
    clicked
}

/// Compact segmented control (sized to fit its labels, used for Footer `EN | 한국어`).
fn compact_segmented_control(
    ui: &mut Ui,
    options: &[&str],
    selected_idx: usize,
) -> Option<usize> {
    let pad = 3.0;
    let gap = 2.0;
    let seg_h = 22.0;
    let font = FontId::new(11.5, semibold_family());
    let widths: Vec<f32> = options
        .iter()
        .map(|s| {
            let g = ui
                .painter()
                .layout_no_wrap((*s).to_string(), font.clone(), TEXT_PRIMARY);
            (g.size().x + 14.0).max(32.0)
        })
        .collect();
    let total_w: f32 =
        widths.iter().sum::<f32>() + gap * (options.len().saturating_sub(1) as f32) + pad * 2.0;
    let (outer_rect, _) =
        ui.allocate_exact_size(Vec2::new(total_w, seg_h + pad * 2.0), Sense::hover());
    ui.painter()
        .rect_filled(outer_rect, CornerRadius::same(9), SURFACE_TRACK);

    let mut clicked = None;
    let mut x = outer_rect.min.x + pad;
    for (i, label) in options.iter().enumerate() {
        let w = widths[i];
        let seg_rect = Rect::from_min_size(Pos2::new(x, outer_rect.min.y + pad), Vec2::new(w, seg_h));
        x += w + gap;
        let resp = ui.interact(
            seg_rect,
            ui.scope_id().with(("cseg", i, *label)),
            Sense::click(),
        );
        let active = i == selected_idx;
        let hovered = resp.hovered();
        if active {
            ui.painter()
                .rect_filled(seg_rect, CornerRadius::same(6), SURFACE_ELEVATED);
        } else if hovered {
            ui.painter()
                .rect_filled(seg_rect, CornerRadius::same(6), SURFACE_HOVER);
        }
        let col = if active || hovered {
            TEXT_PRIMARY
        } else {
            TEXT_SECONDARY
        };
        let galley = ui
            .painter()
            .layout_no_wrap((*label).to_string(), font.clone(), col);
        let pos = snap_pos(
            ui,
            Pos2::new(
                seg_rect.center().x - galley.rect.center().x,
                seg_rect.center().y - galley.rect.center().y,
            ),
        );
        ui.painter().galley(pos, galley, col);
        if resp
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .clicked()
        {
            clicked = Some(i);
        }
    }
    clicked
}

/// 5.3 Toggle Switch Row (`height: 32px`, left label `13px`, right `34x19` pill switch).
fn toggle_switch_row(
    ui: &mut Ui,
    label: &str,
    on: bool,
    dimmed: bool,
    tooltip: Option<&str>,
) -> bool {
    let avail_w = ui.available_width();
    let (row_rect, resp) = ui.allocate_exact_size(Vec2::new(avail_w, 32.0), Sense::click());
    let hovered = resp.hovered();
    let alpha = if dimmed { 0.42 } else { 1.0 };

    if hovered {
        ui.painter().rect_filled(
            row_rect.expand2(Vec2::new(4.0, 0.0)),
            CornerRadius::same(7),
            with_opacity(SURFACE_HOVER, if dimmed { 0.55 } else { 0.75 }),
        );
    }

    let text_col = with_opacity(
        if on || hovered {
            TEXT_PRIMARY
        } else {
            TEXT_SECONDARY
        },
        alpha,
    );
    let galley = ui.painter().layout_no_wrap(
        label.to_string(),
        FontId::new(12.5, FontFamily::Proportional),
        text_col,
    );
    let text_pos = snap_pos(
        ui,
        Pos2::new(
            row_rect.min.x + 2.0 - galley.rect.min.x,
            row_rect.center().y - galley.rect.center().y,
        ),
    );
    ui.painter().galley(text_pos, galley, text_col);

    // Pill switch (34 x 19)
    let sw_w = 34.0;
    let sw_h = 19.0;
    let sw_rect = Rect::from_min_size(
        Pos2::new(row_rect.max.x - sw_w - 2.0, row_rect.center().y - sw_h * 0.5),
        Vec2::new(sw_w, sw_h),
    );
    let track_col = if on {
        with_opacity(if hovered { ACCENT_HOVER } else { ACCENT_ACTIVE }, alpha)
    } else {
        with_opacity(SURFACE_ELEVATED, alpha)
    };
    ui.painter()
        .rect_filled(sw_rect, CornerRadius::same(10), track_col);

    let knob_r = 7.0;
    let knob_x = if on {
        sw_rect.max.x - knob_r - 2.5
    } else {
        sw_rect.min.x + knob_r + 2.5
    };
    ui.painter().circle_filled(
        Pos2::new(knob_x, sw_rect.center().y),
        knob_r,
        with_opacity(ACCENT_THUMB, alpha),
    );

    let resp = resp.on_hover_cursor(egui::CursorIcon::PointingHand);
    let resp = if let Some(tip) = tooltip {
        resp.on_hover_text(tip)
    } else {
        resp
    };
    resp.clicked()
}

/// Studio Graphite slider rail (`surface_track` 4px, `accent_active` fill, 12px `accent_thumb`, zero glow).
fn paint_graphite_slider(
    ui: &mut Ui,
    width: f32,
    value: &mut f32,
    range: RangeInclusive<f32>,
    dimmed: bool,
) -> bool {
    let min_v = *range.start();
    let max_v = *range.end();
    let span = (max_v - min_v).max(1e-6);

    let (rect, resp) = ui.allocate_exact_size(Vec2::new(width.max(40.0), 22.0), Sense::click_and_drag());
    let thumb_r = 6.0; // 12px diameter per UI_GUIDELINES.md
    let track_l = rect.min.x + thumb_r;
    let track_r = (rect.max.x - thumb_r).max(track_l + 1.0);
    let cy = rect.center().y;

    let mut changed = false;
    if (resp.clicked() || resp.dragged()) && resp.interact_pointer_pos().is_some() {
        let px = resp.interact_pointer_pos().unwrap().x;
        let t = ((px - track_l) / (track_r - track_l)).clamp(0.0, 1.0);
        let next = min_v + t * span;
        if (next - *value).abs() > 1e-5 {
            *value = next;
            changed = true;
        }
    }

    let frac = ((*value - min_v) / span).clamp(0.0, 1.0);
    let knob_x = track_l + frac * (track_r - track_l);
    let painter = ui.painter();
    let alpha = if dimmed { 0.40 } else { 1.0 };
    let hovered = resp.hovered() || resp.dragged();

    let rail_rect = Rect::from_min_max(Pos2::new(track_l, cy - 2.0), Pos2::new(track_r, cy + 2.0));
    painter.rect_filled(rail_rect, CornerRadius::same(2), with_opacity(SURFACE_TRACK, alpha));
    // Subtle contrast rim on dark rail so it reads cleanly inside surface_card too
    painter.rect_stroke(
        rail_rect,
        CornerRadius::same(2),
        Stroke::new(1.0, with_opacity(border_subtle(), alpha)),
        StrokeKind::Inside,
    );

    if knob_x > track_l + 0.5 {
        let fill_rect =
            Rect::from_min_max(Pos2::new(track_l, cy - 2.0), Pos2::new(knob_x, cy + 2.0));
        let fill_col = if hovered && !dimmed {
            ACCENT_HOVER
        } else {
            ACCENT_ACTIVE
        };
        painter.rect_filled(fill_rect, CornerRadius::same(2), with_opacity(fill_col, alpha));
    }

    painter.circle_filled(
        Pos2::new(knob_x, cy),
        if hovered { thumb_r + 0.6 } else { thumb_r },
        with_opacity(ACCENT_THUMB, alpha),
    );
    let _ = resp.on_hover_cursor(egui::CursorIcon::PointingHand);
    changed
}

fn labeled_slider(
    ui: &mut Ui,
    label: &str,
    value_text: &str,
    value: &mut f32,
    range: RangeInclusive<f32>,
) -> bool {
    ui.horizontal(|ui| {
        ui.label(egui::RichText::new(label).size(11.5).color(TEXT_SECONDARY));
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.label(
                egui::RichText::new(value_text)
                    .monospace()
                    .size(11.0)
                    .color(TEXT_PRIMARY),
            );
        });
    });
    paint_graphite_slider(ui, ui.available_width(), value, range, false)
}

/// Elevated pill button inside utility accordions (states 3x3 grid, tests). Zero colored borders/glow.
fn flat_tile_button(
    ui: &mut Ui,
    width: f32,
    height: f32,
    label: &str,
    active: bool,
    dot: Option<Color32>,
    play_icon: bool,
    font_size: f32,
    tooltip: Option<&str>,
) -> Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(width.max(32.0), height), Sense::click());
    let hovered = resp.hovered();

    let fill = if active {
        SURFACE_ELEVATED
    } else if hovered {
        SURFACE_HOVER
    } else {
        SURFACE_TRACK
    };
    let text_col = if active || hovered {
        TEXT_PRIMARY
    } else {
        TEXT_SECONDARY
    };

    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(7), fill);
    if active {
        painter.rect_stroke(
            rect,
            CornerRadius::same(7),
            Stroke::new(1.0, Color32::from_rgba_unmultiplied(255, 255, 255, 34)),
            StrokeKind::Inside,
        );
    }

    let font = FontId::new(
        font_size,
        if active {
            semibold_family()
        } else {
            FontFamily::Proportional
        },
    );
    let galley = painter.layout_no_wrap(label.to_string(), font, text_col);
    let center = rect.center();
    let gap = 5.0;

    if let Some(dot_col) = dot {
        let dot_d = 7.0;
        let total_w = (dot_d + gap + galley.size().x).min(rect.width() - 6.0);
        let start_x = center.x - total_w * 0.5;
        paint_flat_dot(painter, Pos2::new(start_x + 3.5, center.y), dot_col);
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                start_x + dot_d + gap - galley.rect.min.x,
                center.y - galley.rect.center().y,
            ),
        );
        painter.galley(text_pos, galley, text_col);
    } else if play_icon {
        let play_sz = 6.5;
        let text_w = galley.size().x;
        let total_w = text_w + gap + play_sz;
        let start_x = center.x - total_w * 0.5;
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                start_x - galley.rect.min.x,
                center.y - galley.rect.center().y,
            ),
        );
        painter.galley(text_pos, galley, text_col);
        paint_play_icon(
            painter,
            Pos2::new(start_x + text_w + gap + play_sz * 0.45, center.y),
            play_sz,
            text_col,
        );
    } else {
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                center.x - galley.rect.center().x,
                center.y - galley.rect.center().y,
            ),
        );
        painter.galley(text_pos, galley, text_col);
    }

    let resp = resp.on_hover_cursor(egui::CursorIcon::PointingHand);
    if let Some(tip) = tooltip {
        resp.on_hover_text(tip)
    } else {
        resp
    }
}

/// Accordion row inside the unified `surface_card` container (separated by `border_subtle` hairlines).
fn grouped_accordion_row(
    ui: &mut Ui,
    open: &mut bool,
    title: &str,
    summary_dot: Option<Color32>,
    summary_text: Option<&str>,
    is_first: bool,
    body: impl FnOnce(&mut Ui),
) {
    if !is_first {
        hairline_divider(ui);
    }
    let avail_w = ui.available_width();
    let (head_rect, head_resp) = ui.allocate_exact_size(Vec2::new(avail_w, 34.0), Sense::click());
    let hovered = head_resp.hovered();
    if head_resp.clicked() {
        *open = !*open;
    }

    let painter = ui.painter();
    if hovered {
        painter.rect_filled(head_rect, CornerRadius::same(6), SURFACE_HOVER);
    }

    let title_col = if *open || hovered {
        TEXT_PRIMARY
    } else {
        TEXT_SECONDARY
    };
    let title_galley = painter.layout_no_wrap(
        title.to_string(),
        FontId::new(12.0, semibold_family()),
        title_col,
    );
    let title_pos = snap_pos(
        ui,
        Pos2::new(
            head_rect.min.x + 10.0 - title_galley.rect.min.x,
            head_rect.center().y - title_galley.rect.center().y,
        ),
    );
    painter.galley(title_pos, title_galley, title_col);

    // Right side: chevron + optional summary badge
    let chev_x = head_rect.max.x - 14.0;
    let chev_col = if *open || hovered {
        TEXT_PRIMARY
    } else {
        TEXT_MUTED
    };
    paint_chevron_stroke(painter, Pos2::new(chev_x, head_rect.center().y), 7.0, *open, chev_col);

    if let Some(sum_txt) = summary_text {
        let sum_galley = painter.layout_no_wrap(
            sum_txt.to_string(),
            FontId::new(11.0, FontFamily::Proportional),
            TEXT_MUTED,
        );
        let text_right = chev_x - 10.0;
        let text_x = text_right - sum_galley.size().x;
        let sum_pos = snap_pos(
            ui,
            Pos2::new(
                text_x - sum_galley.rect.min.x,
                head_rect.center().y - sum_galley.rect.center().y,
            ),
        );
        painter.galley(sum_pos, sum_galley, TEXT_MUTED);
        if let Some(dot_col) = summary_dot {
            paint_flat_dot(painter, Pos2::new(text_x - 8.5, head_rect.center().y), dot_col);
        }
    }

    let _ = head_resp.on_hover_cursor(egui::CursorIcon::PointingHand);

    if *open {
        egui::Frame::new()
            .inner_margin(Margin {
                left: 10,
                right: 10,
                top: 2,
                bottom: 10,
            })
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.spacing_mut().item_spacing = Vec2::new(6.0, 6.0);
                body(ui);
            });
    }
}

fn draw_dashed_rect(painter: &egui::Painter, rect: Rect, dash: f32, gap: f32, stroke: Stroke) {
    let draw_edge = |a: Pos2, b: Pos2| {
        let delta = b - a;
        let len = delta.length();
        if len < 1.0 {
            return;
        }
        let dir = delta / len;
        let mut d = 0.0;
        while d < len {
            let end = (d + dash).min(len);
            painter.line_segment([a + dir * d, a + dir * end], stroke);
            d += dash + gap;
        }
    };
    draw_edge(rect.left_top(), rect.right_top());
    draw_edge(rect.right_top(), rect.right_bottom());
    draw_edge(rect.right_bottom(), rect.left_bottom());
    draw_edge(rect.left_bottom(), rect.left_top());
}

// ---------------------------------------------------------------------------
// Main Overlay UI Builder
// ---------------------------------------------------------------------------

#[allow(deprecated)]
pub fn build_overlay_ui(
    ctx: &egui::Context,
    ui_state: &mut UiState,
    rig: &mut RigController,
    external_skins: &[ExternalSkin],
) -> Vec<UiAction> {
    let mut actions = Vec::new();
    ui_state.interactive_rects.clear();
    ui_state.bubbles.tick();

    let screen = ctx.content_rect();
    let ko = ui_state.lang == "ko";
    let t = |en: &'static str, k: &'static str| if ko { k } else { en };

    // 1. Stacked floating speech & status bubbles (Studio Graphite matte card + 3px left semantic bar)
    if !ui_state.bubbles.active.is_empty() {
        let mut dismiss_idx: Option<usize> = None;
        let max_w = (screen.width() - 64.0).clamp(160.0, 316.0);
        let area = egui::Area::new(Id::new("bubble_stack"))
            .anchor(Align2::LEFT_TOP, Vec2::new(16.0, 16.0))
            .order(Order::Foreground)
            .show(ctx, |ui| {
                ui.set_max_width(max_w);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 7.0;
                    for (idx, b) in ui_state.bubbles.active.iter().enumerate() {
                        let shown: String = b.full_text.chars().take(b.revealed_chars).collect();
                        let frame_resp = egui::Frame::new()
                            .fill(bg_bubble())
                            .stroke(Stroke::new(1.0, border_panel()))
                            .corner_radius(CornerRadius::same(10))
                            .inner_margin(Margin {
                                left: 13,
                                right: 12,
                                top: if b.is_status { 7 } else { 9 },
                                bottom: if b.is_status { 7 } else { 9 },
                            })
                            .show(ui, |ui| {
                                ui.add(
                                    egui::Label::new(
                                        egui::RichText::new(shown)
                                            .size(if b.is_status { 12.0 } else { 12.5 })
                                            .color(if b.is_status {
                                                TEXT_SECONDARY
                                            } else {
                                                TEXT_PRIMARY
                                            }),
                                    )
                                    .wrap(),
                                )
                            })
                            .response;

                        let r = frame_resp.rect;
                        let accent_bar = Rect::from_min_max(
                            Pos2::new(r.min.x + 1.0, r.min.y + 4.0),
                            Pos2::new(r.min.x + 4.0, r.max.y - 4.0),
                        );
                        ui.painter()
                            .rect_filled(accent_bar, CornerRadius::same(2), b.accent);

                        if frame_resp
                            .interact(Sense::click())
                            .on_hover_cursor(egui::CursorIcon::PointingHand)
                            .clicked()
                        {
                            dismiss_idx = Some(idx);
                        }
                    }
                });
            });
        ui_state.interactive_rects.push(area.response.rect.expand(2.0));
        if let Some(i) = dismiss_idx {
            if i < ui_state.bubbles.active.len() {
                ui_state.bubbles.active.remove(i);
            }
        }
    }

    // 2. Move / Resize dashed window frame, corner L-brackets & pill banner (accent_active, zero glow)
    if ui_state.move_unlocked {
        let fg = ctx.layer_painter(egui::LayerId::new(
            Order::Foreground,
            Id::new("move_frame_outline"),
        ));
        let outline_rect = screen.shrink(4.0);
        draw_dashed_rect(
            &fg,
            outline_rect,
            8.0,
            5.0,
            Stroke::new(2.0, with_opacity(ACCENT_ACTIVE, 0.72)),
        );
        let corner_stroke = Stroke::new(2.5, ACCENT_ACTIVE);
        let c = 11.0;
        let pad = 3.0;
        fg.line_segment(
            [
                Pos2::new(screen.min.x + pad, screen.min.y + pad + c),
                Pos2::new(screen.min.x + pad, screen.min.y + pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.min.x + pad, screen.min.y + pad),
                Pos2::new(screen.min.x + pad + c, screen.min.y + pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.max.x - pad - c, screen.min.y + pad),
                Pos2::new(screen.max.x - pad, screen.min.y + pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.max.x - pad, screen.min.y + pad),
                Pos2::new(screen.max.x - pad, screen.min.y + pad + c),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.min.x + pad, screen.max.y - pad - c),
                Pos2::new(screen.min.x + pad, screen.max.y - pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.min.x + pad, screen.max.y - pad),
                Pos2::new(screen.min.x + pad + c, screen.max.y - pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.max.x - pad - c, screen.max.y - pad),
                Pos2::new(screen.max.x - pad, screen.max.y - pad),
            ],
            corner_stroke,
        );
        fg.line_segment(
            [
                Pos2::new(screen.max.x - pad, screen.max.y - pad),
                Pos2::new(screen.max.x - pad, screen.max.y - pad - c),
            ],
            corner_stroke,
        );

        let area = egui::Area::new(Id::new("move_banner"))
            .anchor(Align2::CENTER_TOP, Vec2::new(0.0, 12.0))
            .order(Order::Foreground)
            .show(ctx, |ui| {
                let resp = egui::Frame::new()
                    .fill(bg_panel())
                    .stroke(Stroke::new(1.0, ACCENT_ACTIVE))
                    .corner_radius(CornerRadius::same(14))
                    .inner_margin(Margin::symmetric(12, 5))
                    .show(ui, |ui| {
                        ui.label(
                            egui::RichText::new(t(
                                "MOVE / RESIZE: Drag body or corners (Esc to lock)",
                                "이동 / 크기 조절: 본체나 모서리 드래그 (Esc 잠금)",
                            ))
                            .font(FontId::new(11.5, semibold_family()))
                            .color(TEXT_PRIMARY),
                        );
                    })
                    .response;
                if resp
                    .interact(Sense::drag())
                    .on_hover_cursor(egui::CursorIcon::Move)
                    .drag_started()
                {
                    actions.push(UiAction::StartWindowDrag);
                }
            });
        ui_state.interactive_rects.push(area.response.rect.expand(4.0));
    }

    // 3. Studio Graphite Floating Gear Toggle (5.1: 32x32, radius 9px, dark graphite + white rim + #F2F4F8 gear)
    let gear_area = egui::Area::new(Id::new("hud_gear"))
        .anchor(Align2::RIGHT_TOP, Vec2::new(-14.0, 14.0))
        .order(Order::Foreground)
        .show(ctx, |ui| {
            let (rect, resp) = ui.allocate_exact_size(Vec2::new(32.0, 32.0), Sense::click());
            let hovered = resp.hovered();
            let alpha_scale = if !ui_state.hud_open && !hovered {
                0.78
            } else {
                1.0
            };

            let bg = if hovered {
                Color32::from_rgba_unmultiplied(36, 40, 51, 245)
            } else if ui_state.hud_open {
                Color32::from_rgba_unmultiplied(42, 47, 58, 240)
            } else {
                with_opacity(Color32::from_rgba_unmultiplied(18, 20, 24, 219), alpha_scale)
            };
            let rim = if hovered || ui_state.hud_open {
                Color32::from_rgba_unmultiplied(255, 255, 255, 76)
            } else {
                with_opacity(Color32::from_rgba_unmultiplied(255, 255, 255, 56), alpha_scale)
            };
            let icon_col = with_opacity(TEXT_PRIMARY, alpha_scale);

            let painter = ui.painter();
            painter.rect(
                rect,
                CornerRadius::same(9),
                bg,
                Stroke::new(1.0, rim),
                StrokeKind::Inside,
            );
            paint_gear_icon(painter, rect.center(), 7.6, icon_col);

            if resp
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .on_hover_text(t("Toggle HUD (H)", "설정 열기/닫기 (H)"))
                .clicked()
            {
                ui_state.hud_open = !ui_state.hud_open;
            }
        });
    ui_state.interactive_rects.push(gear_area.response.rect.expand(4.0));

    // 4. Studio Graphite Right Control Panel (Section 6 Frequency-First Layout)
    if ui_state.hud_open {
        let state_col = semantic_state_color(&rig.state_name);
        let state_name_disp = localized_state_label(&rig.state_name, ko);
        let char_title = format_display_name(&rig.manifest.character);

        // Panel geometry: stretches dynamically from top: 56px to bottom: 14px
        let panel_outer_w = (screen.width() - 28.0).min(292.0).max(168.0);
        let pad_x = 14i8;
        let pad_y = 14i8;
        let panel_inner_w = (panel_outer_w - (pad_x as f32 * 2.0)).max(140.0);
        let panel_outer_h = (screen.height() - 56.0 - 14.0).max(180.0);
        let inner_total_h = (panel_outer_h - (pad_y as f32 * 2.0)).max(152.0);
        let footer_h = 44.0;
        let scroll_h = (inner_total_h - footer_h).max(96.0);
        let panel_pos = Pos2::new(
            (screen.max.x - 14.0 - panel_outer_w).max(screen.min.x + 14.0),
            screen.min.y + 56.0,
        );

        let panel_area = egui::Area::new(Id::new("hud_panel"))
            .fixed_pos(panel_pos)
            .constrain(false)
            .order(Order::Foreground)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(bg_panel())
                    .stroke(Stroke::new(1.0, border_panel()))
                    .corner_radius(CornerRadius::same(14))
                    .inner_margin(Margin::symmetric(pad_x, pad_y))
                    .show(ui, |ui| {
                        ui.set_min_size(Vec2::new(panel_inner_w, inner_total_h));
                        ui.set_max_size(Vec2::new(panel_inner_w, inner_total_h));
                        ui.spacing_mut().item_spacing = Vec2::new(6.0, 0.0);

                        egui::ScrollArea::vertical()
                            .min_scrolled_height(scroll_h)
                            .max_height(scroll_h)
                            .auto_shrink([false, false])
                            .show(ui, |ui| {
                                ui.spacing_mut().item_spacing = Vec2::new(6.0, 6.0);

                                // ---- Order 1: Header (Character & Live State) ----
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new(&char_title)
                                            .font(FontId::new(14.0, semibold_family()))
                                            .color(TEXT_PRIMARY),
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        let badge_resp = egui::Frame::new()
                                            .fill(SURFACE_CARD)
                                            .corner_radius(CornerRadius::same(10))
                                            .inner_margin(Margin::symmetric(8, 3))
                                            .show(ui, |ui| {
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 6.0;
                                                    let (dot_r, _) = ui.allocate_exact_size(
                                                        Vec2::new(7.0, 12.0),
                                                        Sense::hover(),
                                                    );
                                                    paint_flat_dot(
                                                        ui.painter(),
                                                        dot_r.center(),
                                                        state_col,
                                                    );
                                                    ui.label(
                                                        egui::RichText::new(state_name_disp)
                                                            .font(FontId::new(11.5, semibold_family()))
                                                            .color(TEXT_PRIMARY),
                                                    );
                                                });
                                            })
                                            .response;
                                        let tip = if ui_state.status_detail.is_empty() {
                                            format!("LIVE · {} fps", ui_state.fps_display)
                                        } else {
                                            format!(
                                                "{} · LIVE · {} fps",
                                                ui_state.status_detail, ui_state.fps_display
                                            )
                                        };
                                        let _ = badge_resp.on_hover_text(tip);
                                    });
                                });
                                ui.add_space(4.0);
                                hairline_divider(ui);
                                ui.add_space(10.0);

                                // ---- Order 2: Unified Audio (SFX) Block ----
                                section_header_label(ui, t("Audio", "효과음 (SFX)"), ko);
                                ui.add_space(2.0);

                                let is_muted = ui_state.sfx_mode == SfxMode::Mute
                                    || ui_state.sfx_volume <= 0.005;
                                let mut vol = ui_state.sfx_volume;
                                let vol_pct = format!("{}%", (vol * 100.0).round() as i32);

                                ui.horizontal(|ui| {
                                    ui.spacing_mut().item_spacing.x = 8.0;
                                    // Mute toggle icon button (28x28)
                                    let mute_tip = if is_muted {
                                        t("Unmute audio", "음소거 해제")
                                    } else {
                                        t("Mute audio", "음소거")
                                    };
                                    let (m_rect, m_resp) =
                                        ui.allocate_exact_size(Vec2::new(28.0, 28.0), Sense::click());
                                    let m_hov = m_resp.hovered();
                                    if m_hov || is_muted {
                                        ui.painter().rect_filled(
                                            m_rect,
                                            CornerRadius::same(7),
                                            if m_hov { SURFACE_HOVER } else { SURFACE_TRACK },
                                        );
                                    }
                                    let m_col = if is_muted {
                                        TEXT_MUTED
                                    } else if m_hov {
                                        TEXT_PRIMARY
                                    } else {
                                        TEXT_SECONDARY
                                    };
                                    paint_speaker_icon(ui.painter(), m_rect.center(), is_muted, m_col);
                                    if m_resp
                                        .on_hover_cursor(egui::CursorIcon::PointingHand)
                                        .on_hover_text(mute_tip)
                                        .clicked()
                                    {
                                        if is_muted {
                                            let restore_mode =
                                                if ui_state.last_active_sfx_mode == SfxMode::Mute {
                                                    SfxMode::Alerts
                                                } else {
                                                    ui_state.last_active_sfx_mode
                                                };
                                            actions.push(UiAction::SetSfxMode(restore_mode));
                                            if ui_state.sfx_volume <= 0.005 {
                                                let restore_v =
                                                    ui_state.last_nonzero_volume.clamp(0.25, 1.0);
                                                actions.push(UiAction::SetSfxVolume(restore_v));
                                            }
                                        } else {
                                            ui_state.last_active_sfx_mode = ui_state.sfx_mode;
                                            if ui_state.sfx_volume > 0.005 {
                                                ui_state.last_nonzero_volume = ui_state.sfx_volume;
                                            }
                                            actions.push(UiAction::SetSfxMode(SfxMode::Mute));
                                        }
                                    }

                                    // Volume slider (fills remaining space minus 36px readout)
                                    let readout_w = 36.0;
                                    let slider_w = (ui.available_width() - readout_w - 8.0).max(48.0);
                                    if paint_graphite_slider(ui, slider_w, &mut vol, 0.0..=1.0, is_muted)
                                    {
                                        if vol > 0.005 {
                                            ui_state.last_nonzero_volume = vol;
                                            if ui_state.sfx_mode == SfxMode::Mute {
                                                let restore_mode =
                                                    if ui_state.last_active_sfx_mode == SfxMode::Mute {
                                                        SfxMode::Alerts
                                                    } else {
                                                        ui_state.last_active_sfx_mode
                                                    };
                                                actions.push(UiAction::SetSfxMode(restore_mode));
                                            }
                                        }
                                        actions.push(UiAction::SetSfxVolume(vol));
                                    }

                                    // Fixed-width right-aligned percentage readout
                                    let (pct_rect, _) = ui.allocate_exact_size(
                                        Vec2::new(readout_w, 22.0),
                                        Sense::hover(),
                                    );
                                    let pct_col = with_opacity(
                                        TEXT_PRIMARY,
                                        if is_muted { 0.40 } else { 1.0 },
                                    );
                                    let pct_galley = ui.painter().layout_no_wrap(
                                        vol_pct,
                                        FontId::new(11.5, FontFamily::Monospace),
                                        pct_col,
                                    );
                                    let pct_pos = snap_pos(
                                        ui,
                                        Pos2::new(
                                            pct_rect.max.x - pct_galley.size().x,
                                            pct_rect.center().y - pct_galley.rect.center().y,
                                        ),
                                    );
                                    ui.painter().galley(pct_pos, pct_galley, pct_col);
                                });

                                let alerts_only_on = if ui_state.sfx_mode == SfxMode::Mute {
                                    ui_state.last_active_sfx_mode == SfxMode::Alerts
                                } else {
                                    ui_state.sfx_mode == SfxMode::Alerts
                                };
                                if toggle_switch_row(
                                    ui,
                                    t("Alerts Only", "알림음만 재생"),
                                    alerts_only_on,
                                    is_muted,
                                    Some(t(
                                        "Play state alerts only (silence touch & work ticks)",
                                        "상태 알림음만 재생 (터치·작업 틱음 음소거)",
                                    )),
                                ) {
                                    let next_mode = if alerts_only_on {
                                        SfxMode::All
                                    } else {
                                        SfxMode::Alerts
                                    };
                                    ui_state.last_active_sfx_mode = next_mode;
                                    actions.push(UiAction::SetSfxMode(next_mode));
                                    if ui_state.sfx_volume <= 0.005 {
                                        let rv = ui_state.last_nonzero_volume.clamp(0.25, 1.0);
                                        actions.push(UiAction::SetSfxVolume(rv));
                                    }
                                }
                                ui.add_space(10.0);

                                // ---- Order 3: Camera (Segmented Presets + Toggle Switches) ----
                                ui.horizontal(|ui| {
                                    section_header_label(ui, t("Camera", "카메라 구도"), ko);
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if ghost_reset_btn(
                                            ui,
                                            t("Reset", "초기화"),
                                            t("Reset camera pan and zoom", "카메라 위치/배율 초기화"),
                                        )
                                        .clicked()
                                        {
                                            actions.push(UiAction::ResetView);
                                        }
                                    });
                                });
                                ui.add_space(2.0);

                                let cam_keys = ["full", "upper", "face"];
                                let cam_labels = [
                                    t("Full Body", "전신"),
                                    t("Upper Body", "상반신"),
                                    t("Face Focus", "얼굴 확대"),
                                ];
                                let cam_sel = cam_keys
                                    .iter()
                                    .position(|&k| k == ui_state.current_cam)
                                    .unwrap_or(1);
                                if let Some(idx) = segmented_control(
                                    ui,
                                    &cam_labels,
                                    cam_sel,
                                    28.0,
                                    if ko { 12.0 } else { 11.5 },
                                ) {
                                    actions.push(UiAction::SetCamera(cam_keys[idx].to_string()));
                                }
                                ui.add_space(2.0);

                                if toggle_switch_row(
                                    ui,
                                    t("Pan View", "시점 이동"),
                                    ui_state.pan_view_mode,
                                    false,
                                    Some(t(
                                        "Left-drag to pan viewpoint (or Right/Ctrl+Drag anytime)",
                                        "좌클릭 드래그로 시점 이동 (우클릭/Ctrl+드래그 상시 가능)",
                                    )),
                                ) {
                                    actions.push(UiAction::TogglePanView);
                                }
                                if toggle_switch_row(
                                    ui,
                                    t("Move / Resize Window", "창 이동/크기"),
                                    ui_state.move_unlocked,
                                    false,
                                    Some(t(
                                        "Unlock overlay window drag and edge resize handles",
                                        "오버레이 창 위치 이동 및 테두리 크기 조절 잠금 해제",
                                    )),
                                ) {
                                    actions.push(UiAction::ToggleMoveUnlocked);
                                }
                                ui.add_space(10.0);

                                // ---- Order 4: Character Skin ----
                                ui.horizontal(|ui| {
                                    section_header_label(
                                        ui,
                                        t("Character Skin", "캐릭터 스킨"),
                                        ko,
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        ui.spacing_mut().item_spacing.x = 2.0;
                                        if ghost_icon_btn(
                                            ui,
                                            Vec2::new(26.0, 26.0),
                                            t("Open Skins Folder", "스킨 폴더 열기"),
                                            |p, c, col| paint_folder_icon(p, c, col),
                                        )
                                        .clicked()
                                        {
                                            actions.push(UiAction::OpenSkinsFolder);
                                        }
                                        if ghost_icon_btn(
                                            ui,
                                            Vec2::new(26.0, 26.0),
                                            t("Scan for installed skin packs", "설치된 스킨 다시 스캔"),
                                            |p, c, col| paint_refresh_icon(p, c, 4.8, col),
                                        )
                                        .clicked()
                                        {
                                            actions.push(UiAction::ReloadSkins);
                                        }
                                    });
                                });
                                ui.add_space(2.0);

                                let mut variant_entries: Vec<(String, String)> =
                                    vec![("standard".to_string(), format_display_name("standard"))];
                                for s in external_skins {
                                    variant_entries
                                        .push((s.id.clone(), format_display_name(&s.label)));
                                }
                                let var_sel = variant_entries
                                    .iter()
                                    .position(|(id, _)| id == &ui_state.current_variant)
                                    .unwrap_or(0);

                                if variant_entries.len() <= 3 {
                                    let var_lbls: Vec<&str> =
                                        variant_entries.iter().map(|(_, l)| l.as_str()).collect();
                                    if let Some(idx) =
                                        segmented_control(ui, &var_lbls, var_sel, 28.0, 12.0)
                                    {
                                        actions.push(UiAction::SetVariant(
                                            variant_entries[idx].0.clone(),
                                        ));
                                    }
                                } else {
                                    let cur_lbl = variant_entries
                                        .get(var_sel)
                                        .map(|(_, l)| l.as_str())
                                        .unwrap_or("Standard");
                                    egui::ComboBox::from_id_salt("skin_dropdown")
                                        .width(ui.available_width())
                                        .selected_text(cur_lbl)
                                        .show_ui(ui, |ui| {
                                            for (id, lbl) in &variant_entries {
                                                let selected = id == &ui_state.current_variant;
                                                if ui.selectable_label(selected, lbl).clicked() {
                                                    actions.push(UiAction::SetVariant(id.clone()));
                                                }
                                            }
                                        });
                                }
                                ui.add_space(12.0);

                                // ---- Order 5: Grouped Utility Accordions (Single surface_card, Collapsed by Default) ----
                                egui::Frame::new()
                                    .fill(SURFACE_CARD)
                                    .corner_radius(CornerRadius::same(10))
                                    .inner_margin(Margin::symmetric(0, 2))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.spacing_mut().item_spacing = Vec2::new(6.0, 0.0);

                                        // 5.1 Antigravity State (Debug/Preview — symmetrical 3x3 grid + ghost Blink)
                                        grouped_accordion_row(
                                            ui,
                                            &mut ui_state.open_state_debug,
                                            t("Antigravity State", "Antigravity 상태"),
                                            Some(state_col),
                                            Some(state_name_disp),
                                            true,
                                            |ui| {
                                                ui.horizontal(|ui| {
                                                    ui.label(
                                                        egui::RichText::new(t(
                                                            "Preview states (keys 1-9)",
                                                            "상태 미리보기 (숫자 1-9)",
                                                        ))
                                                        .size(11.0)
                                                        .color(TEXT_MUTED),
                                                    );
                                                    ui.with_layout(
                                                        Layout::right_to_left(Align::Center),
                                                        |ui| {
                                                            if ghost_text_btn(
                                                                ui,
                                                                t("Blink", "깜빡임"),
                                                                None,
                                                                false,
                                                            )
                                                            .clicked()
                                                            {
                                                                actions.push(UiAction::TriggerBlink);
                                                            }
                                                        },
                                                    );
                                                });

                                                let state_grid = [
                                                    ["idle", "drowsy", "sleeping"],
                                                    ["thinking", "working", "waiting"],
                                                    ["responding", "done", "error"],
                                                ];
                                                let gap = 5.0;
                                                let col_w = ((ui.available_width() - gap * 2.0) / 3.0)
                                                    .max(40.0);
                                                for row in state_grid {
                                                    ui.horizontal(|ui| {
                                                        ui.spacing_mut().item_spacing.x = gap;
                                                        for key in row {
                                                            let lbl = localized_state_label(key, ko);
                                                            let dot = semantic_state_color(key);
                                                            let active = rig.state_name == key;
                                                            if flat_tile_button(
                                                                ui,
                                                                col_w,
                                                                28.0,
                                                                lbl,
                                                                active,
                                                                Some(dot),
                                                                false,
                                                                if ko { 11.0 } else { 10.6 },
                                                                None,
                                                            )
                                                            .clicked()
                                                            {
                                                                actions.push(UiAction::SetState(
                                                                    key.to_string(),
                                                                    true,
                                                                ));
                                                            }
                                                        }
                                                    });
                                                }
                                            },
                                        );

                                        // 5.2 Backdrop & Performance
                                        let fps_summary = format!("{} fps", ui_state.fps_display);
                                        grouped_accordion_row(
                                            ui,
                                            &mut ui_state.open_display_perf,
                                            t("Backdrop & Performance", "배경 및 성능"),
                                            None,
                                            Some(&fps_summary),
                                            false,
                                            |ui| {
                                                let bg_keys = ["transparent", "studio", "checker"];
                                                let bg_labels = [
                                                    t("Transparent", "투명 배경"),
                                                    t("Studio", "스튜디오"),
                                                    t("Checker", "체커보드"),
                                                ];
                                                let bg_sel = bg_keys
                                                    .iter()
                                                    .position(|&k| k == ui_state.backdrop)
                                                    .unwrap_or(0);
                                                if let Some(idx) = segmented_control(
                                                    ui,
                                                    &bg_labels,
                                                    bg_sel,
                                                    26.0,
                                                    11.0,
                                                ) {
                                                    actions.push(UiAction::SetBackdrop(
                                                        bg_keys[idx].to_string(),
                                                    ));
                                                }
                                                let eco_on = ui_state.target_fps <= 30;
                                                if toggle_switch_row(
                                                    ui,
                                                    t("30 fps Eco", "30 fps 절전"),
                                                    eco_on,
                                                    false,
                                                    Some(t(
                                                        "Cap frame rate at 30 fps to save GPU/battery",
                                                        "GPU 및 전력 절약을 위해 30 fps로 제한",
                                                    )),
                                                ) {
                                                    actions.push(UiAction::SetFpsCap(if eco_on {
                                                        60
                                                    } else {
                                                        30
                                                    }));
                                                }
                                            },
                                        );

                                        // 5.3 Companion Tests
                                        grouped_accordion_row(
                                            ui,
                                            &mut ui_state.open_tests,
                                            t("Companion Tests", "테스트 기능"),
                                            None,
                                            None,
                                            false,
                                            |ui| {
                                                let gap = 5.0;
                                                let col_w = ((ui.available_width() - gap * 2.0) / 3.0)
                                                    .max(40.0);
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = gap;
                                                    if flat_tile_button(
                                                        ui,
                                                        col_w,
                                                        28.0,
                                                        t("Bubble", "말풍선"),
                                                        false,
                                                        None,
                                                        true,
                                                        11.0,
                                                        Some(t(
                                                            "Trigger one-shot sample speech bubble",
                                                            "샘플 말풍선 출력",
                                                        )),
                                                    )
                                                    .clicked()
                                                    {
                                                        actions.push(UiAction::TestBubble);
                                                    }
                                                    if flat_tile_button(
                                                        ui,
                                                        col_w,
                                                        28.0,
                                                        t("Heat T1", "과열 1단계"),
                                                        rig.overheat_tier == 1,
                                                        None,
                                                        false,
                                                        11.0,
                                                        Some(t(
                                                            "Toggle Tier 1 mild overheat steam (10m)",
                                                            "과열 1단계 증기 토글 (10분)",
                                                        )),
                                                    )
                                                    .clicked()
                                                    {
                                                        actions.push(UiAction::ToggleHeat(1));
                                                    }
                                                    if flat_tile_button(
                                                        ui,
                                                        col_w,
                                                        28.0,
                                                        t("Heat T2", "과열 2단계"),
                                                        rig.overheat_tier == 2,
                                                        None,
                                                        false,
                                                        11.0,
                                                        Some(t(
                                                            "Toggle Tier 2 medium overheat + sparks (30m)",
                                                            "과열 2단계 증기 + 스파크 토글 (30분)",
                                                        )),
                                                    )
                                                    .clicked()
                                                    {
                                                        actions.push(UiAction::ToggleHeat(2));
                                                    }
                                                });
                                            },
                                        );

                                        // 5.4 Manual Rig Overrides
                                        grouped_accordion_row(
                                            ui,
                                            &mut ui_state.open_manual_rig,
                                            t("Manual Rig Overrides", "수동 리깅 조정"),
                                            None,
                                            None,
                                            false,
                                            |ui| {
                                                ui.horizontal(|ui| {
                                                    ui.label(
                                                        egui::RichText::new(t(
                                                            "Fine-tune pose & suit shader",
                                                            "포즈 및 슈트 셰이더 미세 조정",
                                                        ))
                                                        .size(10.5)
                                                        .color(TEXT_MUTED),
                                                    );
                                                    ui.with_layout(
                                                        Layout::right_to_left(Align::Center),
                                                        |ui| {
                                                            if ghost_text_btn(
                                                                ui,
                                                                t("Auto Reset", "자동 복원"),
                                                                None,
                                                                false,
                                                            )
                                                            .clicked()
                                                            {
                                                                actions.push(
                                                                    UiAction::AutoResetOverrides,
                                                                );
                                                            }
                                                        },
                                                    );
                                                });

                                                let mut gx = rig.overrides.gaze_x.unwrap_or(0.0);
                                                let gx_txt = rig
                                                    .overrides
                                                    .gaze_x
                                                    .map(|v| format!("{v:.2}"))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Gaze X", "시선 X"),
                                                    &gx_txt,
                                                    &mut gx,
                                                    -1.0..=1.0,
                                                ) {
                                                    rig.overrides.gaze_x = Some(gx);
                                                }

                                                let mut gy = rig.overrides.gaze_y.unwrap_or(0.0);
                                                let gy_txt = rig
                                                    .overrides
                                                    .gaze_y
                                                    .map(|v| format!("{v:.2}"))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Gaze Y", "시선 Y"),
                                                    &gy_txt,
                                                    &mut gy,
                                                    -1.0..=1.0,
                                                ) {
                                                    rig.overrides.gaze_y = Some(gy);
                                                }

                                                let mut bl = rig.overrides.blink.unwrap_or(0.0);
                                                let bl_txt = rig
                                                    .overrides
                                                    .blink
                                                    .map(|v| format!("{v:.2}"))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Blink", "눈꺼풀"),
                                                    &bl_txt,
                                                    &mut bl,
                                                    0.0..=1.0,
                                                ) {
                                                    rig.overrides.blink = Some(bl);
                                                }

                                                let mut jw = rig.overrides.jaw.unwrap_or(0.0);
                                                let jw_txt = rig
                                                    .overrides
                                                    .jaw
                                                    .map(|v| format!("{v:.2}"))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Jaw Open", "입 벌림"),
                                                    &jw_txt,
                                                    &mut jw,
                                                    0.0..=1.0,
                                                ) {
                                                    rig.overrides.jaw = Some(jw);
                                                }

                                                let mut br = rig.overrides.brow.unwrap_or(0.0);
                                                let br_txt = rig
                                                    .overrides
                                                    .brow
                                                    .map(|v| format!("{v:.2}"))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Brow Angle", "눈썹 각도"),
                                                    &br_txt,
                                                    &mut br,
                                                    -1.0..=1.0,
                                                ) {
                                                    rig.overrides.brow = Some(br);
                                                }

                                                let mut tl = rig.overrides.head_tilt.unwrap_or(0.0);
                                                let tl_txt = rig
                                                    .overrides
                                                    .head_tilt
                                                    .map(|v| format!("{:.1}°", v * 57.29578))
                                                    .unwrap_or_else(|| "auto".to_string());
                                                if labeled_slider(
                                                    ui,
                                                    t("Head Tilt", "고개 기울기"),
                                                    &tl_txt,
                                                    &mut tl,
                                                    -0.22..=0.22,
                                                ) {
                                                    rig.overrides.head_tilt = Some(tl);
                                                }

                                                let phys_txt =
                                                    format!("{:.2}", rig.overrides.physics_strength);
                                                labeled_slider(
                                                    ui,
                                                    t("Physics Strength", "물리 강도"),
                                                    &phys_txt,
                                                    &mut rig.overrides.physics_strength,
                                                    0.0..=1.6,
                                                );

                                                let glow_txt = format!("{:.2}", rig.overrides.eye_glow);
                                                labeled_slider(
                                                    ui,
                                                    t("Eye Glow", "눈 발광"),
                                                    &glow_txt,
                                                    &mut rig.overrides.eye_glow,
                                                    0.4..=2.0,
                                                );

                                                let mut sm = ui_state.suit_smooth;
                                                let sm_txt =
                                                    format!("{}%", (sm * 100.0).round() as i32);
                                                let c1 = labeled_slider(
                                                    ui,
                                                    t("Suit Soften", "슈트 부드러움"),
                                                    &sm_txt,
                                                    &mut sm,
                                                    0.0..=1.0,
                                                );
                                                let mut pt = ui_state.suit_pattern;
                                                let pt_txt =
                                                    format!("{}%", (pt * 100.0).round() as i32);
                                                let c2 = labeled_slider(
                                                    ui,
                                                    t("Suit Pattern", "슈트 패턴"),
                                                    &pt_txt,
                                                    &mut pt,
                                                    0.0..=1.0,
                                                );
                                                if c1 || c2 {
                                                    actions.push(UiAction::SetSuitFinish(sm, pt));
                                                }
                                            },
                                        );

                                        // 5.5 Controls & Shortcuts
                                        grouped_accordion_row(
                                            ui,
                                            &mut ui_state.open_controls,
                                            t("Controls & Shortcuts", "조작법 및 단축키"),
                                            None,
                                            None,
                                            false,
                                            |ui| {
                                                let rows = [
                                                    (
                                                        t("Click / Drag", "클릭 / 드래그"),
                                                        t(
                                                            "Poke, rub, or pet",
                                                            "찌르기 · 문지르기 · 쓰다듬기",
                                                        ),
                                                    ),
                                                    (
                                                        t("Right / Ctrl+Drag", "우클릭 / Ctrl+드래그"),
                                                        t("Pan viewpoint", "시점 이동 (팬)"),
                                                    ),
                                                    (
                                                        t("Scroll", "마우스 휠"),
                                                        t("Zoom viewpoint", "확대 / 축소"),
                                                    ),
                                                    (
                                                        t("Shift / Alt+Drag", "Shift / Alt+드래그"),
                                                        t("Move window", "창 위치 이동"),
                                                    ),
                                                    (
                                                        "H · 1-9 · Esc",
                                                        t(
                                                            "HUD · States · Lock",
                                                            "HUD · 상태 전환 · 잠금",
                                                        ),
                                                    ),
                                                ];
                                                for (k, d) in rows {
                                                    ui.horizontal(|ui| {
                                                        egui::Frame::new()
                                                            .fill(SURFACE_TRACK)
                                                            .corner_radius(CornerRadius::same(5))
                                                            .inner_margin(Margin::symmetric(6, 2))
                                                            .show(ui, |ui| {
                                                                ui.label(
                                                                    egui::RichText::new(k)
                                                                        .monospace()
                                                                        .size(10.0)
                                                                        .color(TEXT_PRIMARY),
                                                                );
                                                            });
                                                        ui.with_layout(
                                                            Layout::right_to_left(Align::Center),
                                                            |ui| {
                                                                ui.label(
                                                                    egui::RichText::new(d)
                                                                        .size(10.5)
                                                                        .color(TEXT_SECONDARY),
                                                                );
                                                            },
                                                        );
                                                    });
                                                }
                                            },
                                        );
                                    });
                                ui.add_space(6.0);
                            });

                        // ---- Order 6: Pinned Footer (Language Segmented + Ghost Quit App) ----
                        ui.add_space(6.0);
                        hairline_divider(ui);
                        ui.add_space(8.0);
                        ui.horizontal(|ui| {
                            if let Some(idx) =
                                compact_segmented_control(ui, &["EN", "한국어"], if ko { 1 } else { 0 })
                            {
                                actions.push(UiAction::SetLang(if idx == 1 {
                                    "ko".to_string()
                                } else {
                                    "en".to_string()
                                }));
                            }
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if ghost_text_btn(
                                    ui,
                                    t("Quit App", "앱 종료"),
                                    Some(t(
                                        "Exit Desktop Companion",
                                        "데스크톱 컴패니언 종료",
                                    )),
                                    true,
                                )
                                .clicked()
                                {
                                    actions.push(UiAction::QuitApp);
                                }
                            });
                        });
                    });
            });
        ui_state.interactive_rects.push(panel_area.response.rect.expand(4.0));

        // Subtle neutral corner resize grip while HUD is open
        let grip_rect = Rect::from_min_max(
            Pos2::new(screen.max.x - 18.0, screen.max.y - 18.0),
            Pos2::new(screen.max.x, screen.max.y),
        );
        let grip_area = egui::Area::new(Id::new("se_grip"))
            .fixed_pos(grip_rect.min)
            .order(Order::Foreground)
            .show(ctx, |ui| {
                let (rect, resp) = ui.allocate_exact_size(Vec2::new(18.0, 18.0), Sense::drag());
                let painter = ui.painter();
                let col = if resp.hovered() || resp.dragged() {
                    TEXT_PRIMARY
                } else {
                    with_opacity(TEXT_SECONDARY, 0.72)
                };
                let br = Pos2::new(rect.max.x - 4.0, rect.max.y - 4.0);
                painter.line_segment([Pos2::new(br.x - 9.0, br.y), br], Stroke::new(1.8, col));
                painter.line_segment([Pos2::new(br.x, br.y - 9.0), br], Stroke::new(1.8, col));
                if resp
                    .on_hover_cursor(egui::CursorIcon::ResizeNwSe)
                    .drag_started()
                {
                    actions.push(UiAction::StartResizeSe);
                }
            });
        ui_state.interactive_rects.push(grip_area.response.rect.expand(4.0));
    }

    actions
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{embedded_manifest_json, Manifest};

    #[test]
    fn hud_renders_all_sections_en_and_ko_without_panic() {
        let manifest: Manifest =
            serde_json::from_str(embedded_manifest_json()).expect("valid manifest");
        let mut rig = RigController::new(manifest);
        let ctx = egui::Context::default();
        configure_egui_style_and_fonts(&ctx);

        let two_skins = vec![ExternalSkin {
            id: "variation".to_string(),
            label: "variation".to_string(),
            layers: std::collections::BTreeMap::new(),
        }];
        let many_skins: Vec<ExternalSkin> = (1..=4)
            .map(|i| ExternalSkin {
                id: format!("skin_{i}"),
                label: format!("skin_{i}"),
                layers: std::collections::BTreeMap::new(),
            })
            .collect();

        for (lang, skins) in [("en", &two_skins), ("ko", &many_skins)] {
            let mut ui_state = UiState::default();
            ui_state.lang = lang.to_string();
            ui_state.hud_open = true;
            ui_state.move_unlocked = true;
            ui_state.open_state_debug = true;
            ui_state.open_display_perf = true;
            ui_state.open_tests = true;
            ui_state.open_manual_rig = true;
            ui_state.open_controls = true;
            ui_state.bubbles.push_single(
                "Test bubble message",
                semantic_state_color("responding"),
                false,
                false,
                5.0,
            );

            let mut raw = egui::RawInput::default();
            raw.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(420.0, 540.0)));
            let mut output = ctx.run_ui(raw, |ctx| {
                let _ = build_overlay_ui(ctx, &mut ui_state, &mut rig, skins);
            });
            output.textures_delta.clear();
            assert!(
                !output.shapes.is_empty(),
                "expected painted egui shapes for {lang}"
            );
            assert!(
                ui_state.interactive_rects.len() >= 4,
                "expected bubble + move banner + gear + panel + grip rects"
            );
        }

        // Verify HUD panel height grows dynamically when the window becomes taller
        let mut ui_state = UiState::default();
        ui_state.hud_open = true;
        let mut measure_panel_h = |win_h: f32| -> f32 {
            let mut raw = egui::RawInput::default();
            raw.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(420.0, win_h)));
            let mut out = ctx.run_ui(raw, |ctx| {
                let _ = build_overlay_ui(ctx, &mut ui_state, &mut rig, &two_skins);
            });
            out.textures_delta.clear();
            ui_state
                .interactive_rects
                .iter()
                .map(|r| r.height())
                .fold(0.0_f32, f32::max)
        };
        let h_small = measure_panel_h(540.0);
        let h_large = measure_panel_h(820.0);
        assert!(
            h_large > h_small + 200.0,
            "expected HUD panel height to grow with window height (small={h_small}, large={h_large})"
        );
    }
}
