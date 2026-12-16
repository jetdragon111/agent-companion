//! `egui` overlay UI: high-contrast vector cyan gear toggle, stacked typewriter speech bubbles
//! (with in-place status pill updates & 90s deduplication), move/resize frame & banner, and
//! glassmorphic collapsible HUD styled for 1:1 visual parity with `viewer/index.html` + `style.css`.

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

// Palette matching `viewer/style.css` CSS custom properties
const TEXT_MAIN: Color32 = Color32::from_rgb(230, 238, 245);
const TEXT_MUTED: Color32 = Color32::from_rgb(143, 163, 184);
const ACCENT: Color32 = Color32::from_rgb(44, 230, 255);
const LIVE_GREEN: Color32 = Color32::from_rgb(41, 245, 168);
const DANGER_TEXT: Color32 = Color32::from_rgb(255, 184, 184);

#[inline]
fn panel_bg() -> Color32 { Color32::from_rgba_unmultiplied(13, 18, 26, 228) }
#[inline]
fn panel_border() -> Color32 { Color32::from_rgba_unmultiplied(140, 190, 220, 48) }
#[inline]
fn divider_col() -> Color32 { Color32::from_rgba_unmultiplied(140, 190, 220, 32) }
#[inline]
fn accent_soft() -> Color32 { Color32::from_rgba_unmultiplied(44, 230, 255, 44) }
#[inline]
fn accent_glow() -> Color32 { Color32::from_rgba_unmultiplied(44, 230, 255, 24) }
#[inline]
fn chip_bg() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 11) }
#[inline]
fn chip_bg_hover() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 23) }
#[inline]
fn chip_border() -> Color32 { Color32::from_rgba_unmultiplied(140, 190, 220, 48) }
#[inline]
fn chip_border_hover() -> Color32 { Color32::from_rgba_unmultiplied(44, 230, 255, 118) }
#[inline]
fn card_bg() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 7) }
#[inline]
fn card_bg_open() -> Color32 { Color32::from_rgba_unmultiplied(255, 255, 255, 11) }
#[inline]
fn card_border() -> Color32 { Color32::from_rgba_unmultiplied(140, 190, 220, 38) }
#[inline]
fn card_border_open() -> Color32 { Color32::from_rgba_unmultiplied(140, 190, 220, 64) }
#[inline]
fn live_green_bg() -> Color32 { Color32::from_rgba_unmultiplied(41, 245, 168, 30) }
#[inline]
fn live_green_border() -> Color32 { Color32::from_rgba_unmultiplied(41, 245, 168, 102) }
#[inline]
fn danger_bg() -> Color32 { Color32::from_rgba_unmultiplied(255, 72, 72, 32) }
#[inline]
fn danger_bg_hover() -> Color32 { Color32::from_rgba_unmultiplied(255, 72, 72, 68) }
#[inline]
fn danger_border() -> Color32 { Color32::from_rgba_unmultiplied(255, 92, 92, 110) }
#[inline]
fn danger_border_hover() -> Color32 { Color32::from_rgba_unmultiplied(255, 110, 110, 215) }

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
    pub target_fps: u32,
    pub backdrop: String,
    pub suit_smooth: f32,
    pub suit_pattern: f32,
    pub bubbles: BubbleManager,
    pub interactive_rects: Vec<Rect>,
    open_controls: bool,
    open_display_perf: bool,
    open_tests: bool,
    open_manual_rig: bool,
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
            target_fps: 60,
            backdrop: "transparent".to_string(),
            suit_smooth: 0.78,
            suit_pattern: 0.65,
            bubbles: BubbleManager::default(),
            interactive_rects: Vec::new(),
            open_controls: false,
            open_display_perf: false,
            open_tests: false,
            open_manual_rig: false,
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

/// Configure crisp dark glassmorphic visuals and hinted Segoe UI + Malgun Gothic font stack.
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

        // Dedicated Semibold family matching CSS `font-weight: 500/600` (egui `.strong()` only brightens color)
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
        floating: false,
        bar_width: 6.0,
        handle_min_length: 24.0,
        bar_inner_margin: 4.0,
        bar_outer_margin: 2.0,
        ..egui::style::ScrollStyle::solid()
    };

    let mut visuals = egui::Visuals::dark();
    visuals.text_options.font_hinting = true;
    visuals.text_options.subpixel_binning = false;
    visuals.text_options.color_transfer_function =
        egui::epaint::FontColorTransferFunction::Gamma(0.72);
    visuals.window_fill = panel_bg();
    visuals.panel_fill = panel_bg();
    visuals.window_stroke = Stroke::new(1.0, panel_border());
    visuals.window_corner_radius = CornerRadius::same(14);
    visuals.extreme_bg_color = Color32::from_rgba_unmultiplied(18, 26, 38, 175);
    visuals.override_text_color = Some(TEXT_MAIN);
    visuals.widgets.noninteractive.bg_fill = Color32::from_rgba_unmultiplied(255, 255, 255, 16);
    visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0, TEXT_MUTED);
    visuals.widgets.inactive.bg_fill = Color32::from_rgba_unmultiplied(150, 175, 200, 68);
    visuals.widgets.inactive.weak_bg_fill = Color32::from_rgba_unmultiplied(150, 175, 200, 68);
    visuals.widgets.hovered.bg_fill = Color32::from_rgba_unmultiplied(165, 195, 220, 118);
    visuals.widgets.active.bg_fill = Color32::from_rgba_unmultiplied(44, 230, 255, 155);
    style.visuals = visuals;
    ctx.set_style_of(egui::Theme::Dark, style);
}

pub fn rgb_f32_to_color32(c: [f32; 3]) -> Color32 {
    Color32::from_rgb(
        (c[0].clamp(0.0, 1.0) * 255.0).round() as u8,
        (c[1].clamp(0.0, 1.0) * 255.0).round() as u8,
        (c[2].clamp(0.0, 1.0) * 255.0).round() as u8,
    )
}

// ---------------------------------------------------------------------------
// Vector icon painters (100% font-independent, crisp at any DPI)
// ---------------------------------------------------------------------------

fn paint_gear_icon(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    let ring_r = radius * 0.50;
    let ring_stroke = (radius * 0.24).max(1.7);
    painter.circle_stroke(center, ring_r, Stroke::new(ring_stroke, color));

    let inner_r = radius * 0.56;
    let outer_r = radius * 0.94;
    let half_w_in = radius * 0.165;
    let half_w_out = radius * 0.125;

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

fn paint_refresh_icon(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    // Clockwise circular arc ending at top-right (-50 deg) with arrowhead pointing clockwise
    let steps = 20usize;
    let start_ang = 35.0_f32.to_radians();
    let sweep = 275.0_f32.to_radians();
    let end_ang = start_ang + sweep; // 310 deg (-50 deg, top-right)
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let t = i as f32 / steps as f32;
        let a = start_ang + t * sweep;
        pts.push(center + Vec2::new(a.cos(), a.sin()) * radius);
    }
    painter.add(Shape::line(pts, Stroke::new(1.45, color)));

    let tip = center + Vec2::new(end_ang.cos(), end_ang.sin()) * radius;
    let tangent = Vec2::new(-end_ang.sin(), end_ang.cos()); // clockwise direction
    let radial = Vec2::new(end_ang.cos(), end_ang.sin());
    let arrow = vec![
        tip + tangent * (radius * 0.34),
        tip - tangent * (radius * 0.42) + radial * (radius * 0.42),
        tip - tangent * (radius * 0.42) - radial * (radius * 0.40),
    ];
    painter.add(Shape::convex_polygon(arrow, color, Stroke::NONE));
}

fn paint_glow_dot(painter: &egui::Painter, center: Pos2, radius: f32, color: Color32) {
    let [r, g, b, _] = color.to_srgba_unmultiplied();
    painter.circle_filled(
        center,
        radius * 1.95,
        Color32::from_rgba_unmultiplied(r, g, b, 52),
    );
    painter.circle_filled(
        center,
        radius * 1.35,
        Color32::from_rgba_unmultiplied(r, g, b, 110),
    );
    painter.circle_filled(center, radius, color);
}

fn paint_chevron(painter: &egui::Painter, center: Pos2, size: f32, open: bool, color: Color32) {
    let pts = if open {
        vec![
            Pos2::new(center.x - size * 0.55, center.y - size * 0.30),
            Pos2::new(center.x + size * 0.55, center.y - size * 0.30),
            Pos2::new(center.x, center.y + size * 0.45),
        ]
    } else {
        vec![
            Pos2::new(center.x - size * 0.30, center.y - size * 0.55),
            Pos2::new(center.x + size * 0.45, center.y),
            Pos2::new(center.x - size * 0.30, center.y + size * 0.55),
        ]
    };
    painter.add(Shape::convex_polygon(pts, color, Stroke::NONE));
}

fn paint_play_icon(painter: &egui::Painter, center: Pos2, size: f32, color: Color32) {
    let pts = vec![
        Pos2::new(center.x - size * 0.40, center.y - size * 0.52),
        Pos2::new(center.x + size * 0.52, center.y),
        Pos2::new(center.x - size * 0.40, center.y + size * 0.52),
    ];
    painter.add(Shape::convex_polygon(pts, color, Stroke::NONE));
}

// ---------------------------------------------------------------------------
// Reusable glassmorphic widgets matching `viewer/style.css`
// ---------------------------------------------------------------------------

fn section_title_text(ui: &mut Ui, title: &str, ko: bool) {
    let label = if ko {
        title.to_string()
    } else {
        title.to_uppercase()
    };
    ui.label(
        egui::RichText::new(label)
            .font(FontId::new(11.0, semibold_family()))
            .color(TEXT_MUTED),
    );
}

fn mini_btn(ui: &mut Ui, label: &str, active: bool) -> Response {
    let font = FontId::new(11.0, if active { semibold_family() } else { FontFamily::Proportional });
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font, TEXT_MAIN);
    let desired = Vec2::new((galley.size().x + 15.0).max(28.0), 22.0);
    let (rect, resp) = ui.allocate_exact_size(desired, Sense::click());
    let hovered = resp.hovered();

    let (fill, border, text_col) = if active {
        (
            Color32::from_rgba_unmultiplied(44, 230, 255, 52),
            Color32::from_rgba_unmultiplied(44, 230, 255, 184),
            Color32::WHITE,
        )
    } else if hovered {
        (
            Color32::from_rgba_unmultiplied(255, 255, 255, 22),
            ACCENT,
            TEXT_MAIN,
        )
    } else {
        (
            Color32::from_rgba_unmultiplied(255, 255, 255, 13),
            panel_border(),
            TEXT_MUTED,
        )
    };

    let painter = ui.painter();
    painter.rect(
        rect,
        CornerRadius::same(6),
        fill,
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    let text_pos = snap_pos(
        ui,
        Pos2::new(
            rect.center().x - galley.rect.center().x,
            rect.center().y - galley.rect.center().y,
        ),
    );
    painter.galley(text_pos, galley, text_col);
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
}

fn mini_refresh_btn(ui: &mut Ui, tooltip: &str) -> Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(24.0, 22.0), Sense::click());
    let hovered = resp.hovered();
    let fill = if hovered {
        Color32::from_rgba_unmultiplied(255, 255, 255, 22)
    } else {
        Color32::from_rgba_unmultiplied(255, 255, 255, 13)
    };
    let border = if hovered { ACCENT } else { panel_border() };
    let icon_col = if hovered { TEXT_MAIN } else { TEXT_MUTED };

    let painter = ui.painter();
    painter.rect(
        rect,
        CornerRadius::same(6),
        fill,
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    paint_refresh_icon(painter, rect.center(), 4.8, icon_col);
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(tooltip)
}

struct ChipSpec<'a> {
    label: &'a str,
    active: bool,
    dot: Option<Color32>,
    font_size: f32,
    danger: bool,
    play_icon: bool,
    tooltip: Option<&'a str>,
}

impl<'a> ChipSpec<'a> {
    fn simple(label: &'a str, active: bool) -> Self {
        Self {
            label,
            active,
            dot: None,
            font_size: 12.0,
            danger: false,
            play_icon: false,
            tooltip: None,
        }
    }
}

fn chip_button(ui: &mut Ui, width: f32, height: f32, spec: &ChipSpec<'_>) -> Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(width.max(32.0), height), Sense::click());
    let hovered = resp.hovered();

    let (fill, border, border_w, text_col) = if spec.danger {
        if hovered {
            (danger_bg_hover(), danger_border_hover(), 1.0, Color32::WHITE)
        } else {
            (danger_bg(), danger_border(), 1.0, DANGER_TEXT)
        }
    } else if spec.active {
        (accent_soft(), ACCENT, 1.15, Color32::WHITE)
    } else if hovered {
        (chip_bg_hover(), chip_border_hover(), 1.0, Color32::WHITE)
    } else {
        (chip_bg(), chip_border(), 1.0, TEXT_MAIN)
    };

    let painter = ui.painter();
    if spec.active && !spec.danger {
        painter.rect_stroke(
            rect.expand(1.0),
            CornerRadius::same(9),
            Stroke::new(2.0, accent_glow()),
            StrokeKind::Outside,
        );
    }
    painter.rect(
        rect,
        CornerRadius::same(8),
        fill,
        Stroke::new(border_w, border),
        StrokeKind::Inside,
    );

    let font = FontId::new(
        spec.font_size,
        if spec.active || spec.danger {
            semibold_family()
        } else {
            FontFamily::Proportional
        },
    );
    let has_dot = spec.dot.is_some();
    let dot_r = 3.5;
    let gap = if spec.font_size <= 11.5 { 5.0 } else { 6.0 };
    let icon_extra = if has_dot {
        dot_r * 2.0 + gap
    } else if spec.play_icon {
        7.5 + gap
    } else {
        0.0
    };
    let max_text_w = (rect.width() - 10.0 - icon_extra).max(20.0);

    let galley = if has_dot || spec.play_icon {
        painter.layout_no_wrap(spec.label.to_string(), font, text_col)
    } else {
        let mut job = egui::text::LayoutJob::simple(
            spec.label.to_string(),
            font,
            text_col,
            max_text_w,
        );
        job.halign = Align::Center;
        painter.layout_job(job)
    };

    let text_sz = galley.size();
    let center = rect.center();

    if let Some(dot_col) = spec.dot {
        let total_w = (dot_r * 2.0 + gap + text_sz.x).min(rect.width() - 8.0);
        let start_x = center.x - total_w * 0.5;
        let dot_center = Pos2::new(start_x + dot_r, center.y);
        paint_glow_dot(painter, dot_center, dot_r, dot_col);
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                start_x + dot_r * 2.0 + gap - galley.rect.min.x,
                center.y - galley.rect.center().y,
            ),
        );
        painter.galley(text_pos, galley, text_col);
    } else if spec.play_icon {
        let play_sz = 6.5;
        let total_w = text_sz.x + gap + play_sz;
        let start_x = center.x - total_w * 0.5;
        let text_pos = snap_pos(
            ui,
            Pos2::new(
                start_x - galley.rect.min.x,
                center.y - galley.rect.center().y,
            ),
        );
        painter.galley(text_pos, galley, text_col);
        let play_center = Pos2::new(start_x + text_sz.x + gap + play_sz * 0.45, center.y);
        paint_play_icon(painter, play_center, play_sz, text_col);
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
    if let Some(tip) = spec.tooltip {
        resp.on_hover_text(tip)
    } else {
        resp
    }
}

fn chip_row_clicked(ui: &mut Ui, height: f32, specs: &[ChipSpec<'_>]) -> Option<usize> {
    if specs.is_empty() {
        return None;
    }
    let gap = 6.0;
    let avail = ui.available_width();
    let cols = specs.len() as f32;
    let col_w = ((avail - gap * (cols - 1.0)) / cols).max(36.0);
    let mut clicked = None;
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = gap;
        for (i, spec) in specs.iter().enumerate() {
            if chip_button(ui, col_w, height, spec).clicked() {
                clicked = Some(i);
            }
        }
    });
    clicked
}

fn collapsible_card(
    ui: &mut Ui,
    open: &mut bool,
    title: &str,
    ko: bool,
    body: impl FnOnce(&mut Ui),
) {
    let is_open = *open;
    let fill = if is_open { card_bg_open() } else { card_bg() };
    let border = if is_open { card_border_open() } else { card_border() };

    egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let head_w = ui.available_width();
            let (head_rect, head_resp) =
                ui.allocate_exact_size(Vec2::new(head_w, 18.0), Sense::click());
            let hovered = head_resp.hovered();
            if head_resp.clicked() {
                *open = !*open;
            }
            let title_text = if ko {
                title.to_string()
            } else {
                title.to_uppercase()
            };
            let title_col = if hovered || *open {
                TEXT_MAIN
            } else {
                TEXT_MUTED
            };
            let painter = ui.painter();
            let title_galley = painter.layout_no_wrap(
                title_text,
                FontId::new(11.0, semibold_family()),
                title_col,
            );
            let title_pos = snap_pos(
                ui,
                Pos2::new(
                    head_rect.min.x - title_galley.rect.min.x,
                    head_rect.center().y - title_galley.rect.center().y,
                ),
            );
            painter.galley(title_pos, title_galley, title_col);
            let chev_col = if *open {
                ACCENT
            } else if hovered {
                TEXT_MAIN
            } else {
                TEXT_MUTED
            };
            paint_chevron(
                painter,
                Pos2::new(head_rect.max.x - 5.0, head_rect.center().y),
                7.0,
                *open,
                chev_col,
            );
            let _ = head_resp.on_hover_cursor(egui::CursorIcon::PointingHand);

            if *open {
                ui.add_space(6.0);
                let (div_rect, _) =
                    ui.allocate_exact_size(Vec2::new(ui.available_width(), 1.0), Sense::hover());
                ui.painter()
                    .rect_filled(div_rect, CornerRadius::ZERO, divider_col());
                ui.add_space(6.0);
                body(ui);
            }
        });
}

fn labeled_slider(
    ui: &mut Ui,
    label: &str,
    value_text: &str,
    value: &mut f32,
    range: RangeInclusive<f32>,
) -> bool {
    let min_v = *range.start();
    let max_v = *range.end();
    let span = (max_v - min_v).max(1e-6);

    ui.horizontal(|ui| {
        ui.label(egui::RichText::new(label).size(11.0).color(TEXT_MUTED));
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.label(egui::RichText::new(value_text).size(11.0).color(TEXT_MAIN));
        });
    });

    let avail_w = ui.available_width();
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(avail_w, 16.0), Sense::click_and_drag());
    let thumb_r = 5.5;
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

    let track_rect = Rect::from_min_max(Pos2::new(track_l, cy - 2.0), Pos2::new(track_r, cy + 2.0));
    painter.rect_filled(
        track_rect,
        CornerRadius::same(2),
        Color32::from_rgba_unmultiplied(140, 190, 220, 52),
    );
    if knob_x > track_l + 0.5 {
        let fill_rect =
            Rect::from_min_max(Pos2::new(track_l, cy - 2.0), Pos2::new(knob_x, cy + 2.0));
        painter.rect_filled(fill_rect, CornerRadius::same(2), ACCENT);
    }

    let hovered = resp.hovered() || resp.dragged();
    let knob_center = Pos2::new(knob_x, cy);
    if hovered {
        painter.circle_filled(
            knob_center,
            thumb_r + 3.0,
            Color32::from_rgba_unmultiplied(44, 230, 255, 58),
        );
    }
    painter.circle_filled(
        knob_center,
        if hovered { thumb_r + 0.7 } else { thumb_r },
        if hovered {
            Color32::from_rgb(135, 245, 255)
        } else {
            ACCENT
        },
    );
    let _ = resp.on_hover_cursor(egui::CursorIcon::PointingHand);
    changed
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
// Main overlay UI builder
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

    // 1. Stacked floating speech bubbles (top-left, matching viewer/style.css)
    if !ui_state.bubbles.active.is_empty() {
        let mut dismiss_idx: Option<usize> = None;
        let top_y = if ui_state.hud_open { 56.0 } else { 16.0 };
        let max_w = (screen.width() - 68.0).clamp(160.0, 316.0);
        let area = egui::Area::new(Id::new("bubble_stack"))
            .anchor(Align2::LEFT_TOP, Vec2::new(16.0, top_y))
            .order(Order::Foreground)
            .show(ctx, |ui| {
                ui.set_max_width(max_w);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 7.0;
                    for (idx, b) in ui_state.bubbles.active.iter().enumerate() {
                        let shown: String = b.full_text.chars().take(b.revealed_chars).collect();
                        let frame_resp = egui::Frame::new()
                            .fill(Color32::from_rgba_unmultiplied(11, 17, 26, 232))
                            .stroke(Stroke::new(
                                1.0,
                                Color32::from_rgba_unmultiplied(140, 200, 235, 72),
                            ))
                            .corner_radius(CornerRadius {
                                nw: 12,
                                ne: 12,
                                se: 12,
                                sw: 4,
                            })
                            .inner_margin(Margin {
                                left: 13,
                                right: 12,
                                top: if b.is_status { 6 } else { 8 },
                                bottom: if b.is_status { 6 } else { 8 },
                            })
                            .show(ui, |ui| {
                                ui.add(
                                    egui::Label::new(
                                        egui::RichText::new(shown)
                                            .size(if b.is_status { 11.8 } else { 12.5 })
                                            .color(if b.is_status {
                                                Color32::from_rgb(207, 228, 245)
                                            } else {
                                                Color32::from_rgb(237, 245, 252)
                                            }),
                                    )
                                    .wrap(),
                                )
                            })
                            .response;

                        // Left 3px state-accent stripe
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

    // 2. Move / Resize dashed window frame, corner L-brackets & pill banner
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
            Stroke::new(2.0, Color32::from_rgba_unmultiplied(44, 230, 255, 166)),
        );
        let corner_stroke = Stroke::new(2.5, ACCENT);
        let c = 11.0;
        let pad = 3.0;
        // NW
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
        // NE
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
        // SW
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
        // SE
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
                    .fill(Color32::from_rgba_unmultiplied(11, 20, 32, 236))
                    .stroke(Stroke::new(1.0, ACCENT))
                    .corner_radius(CornerRadius::same(16))
                    .inner_margin(Margin::symmetric(12, 5))
                    .show(ui, |ui| {
                        ui.label(
                            egui::RichText::new(t(
                                "MOVE / RESIZE: Drag body or corners (Esc to lock)",
                                "이동 / 크기 조절: 본체나 모서리 드래그 (Esc 잠금)",
                            ))
                            .font(FontId::new(11.5, semibold_family()))
                            .color(Color32::from_rgb(232, 248, 255)),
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

    // 3. High-contrast vector cyan gear HUD toggle button (always visible at top-right)
    let gear_area = egui::Area::new(Id::new("hud_gear"))
        .anchor(Align2::RIGHT_TOP, Vec2::new(-14.0, 14.0))
        .order(Order::Foreground)
        .show(ctx, |ui| {
            let (rect, resp) = ui.allocate_exact_size(Vec2::new(36.0, 36.0), Sense::click());
            let hovered = resp.hovered();
            let alpha_scale = if !ui_state.hud_open && !hovered {
                0.76
            } else {
                1.0
            };
            let scale_a = |a: u8| ((a as f32) * alpha_scale).round() as u8;

            let bg = if hovered {
                Color32::from_rgba_unmultiplied(20, 42, 64, scale_a(245))
            } else {
                Color32::from_rgba_unmultiplied(14, 24, 38, scale_a(228))
            };
            let border = if hovered {
                Color32::from_rgba_unmultiplied(139, 246, 255, 255)
            } else {
                Color32::from_rgba_unmultiplied(44, 230, 255, scale_a(186))
            };
            let glow = if hovered {
                Color32::from_rgba_unmultiplied(44, 230, 255, 84)
            } else {
                Color32::from_rgba_unmultiplied(44, 230, 255, scale_a(40))
            };
            let icon_col = if hovered {
                Color32::WHITE
            } else {
                Color32::from_rgba_unmultiplied(94, 240, 255, scale_a(255))
            };

            let painter = ui.painter();
            painter.rect_stroke(
                rect.expand(1.5),
                CornerRadius::same(11),
                Stroke::new(3.0, glow),
                StrokeKind::Outside,
            );
            painter.rect(
                rect,
                CornerRadius::same(10),
                bg,
                Stroke::new(1.5, border),
                StrokeKind::Inside,
            );
            paint_gear_icon(painter, rect.center(), 8.4, icon_col);

            if resp
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .on_hover_text("Toggle HUD (H)")
                .clicked()
            {
                ui_state.hud_open = !ui_state.hud_open;
            }
        });
    ui_state.interactive_rects.push(gear_area.response.rect.expand(4.0));

    // 4. Collapsible HUD Control Panel + Top-Left Status Pill + SE Resize Grip
    if ui_state.hud_open {
        let eye_col = rig
            .manifest
            .states
            .get(&rig.state_name)
            .map(|s| rgb_f32_to_color32(s.eye_color))
            .unwrap_or(ACCENT);

        // Top-left floating status pill (matching `.status-pill`)
        let pill_area = egui::Area::new(Id::new("status_pill"))
            .anchor(Align2::LEFT_TOP, Vec2::new(14.0, 14.0))
            .order(Order::Foreground)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(panel_bg())
                    .stroke(Stroke::new(1.0, panel_border()))
                    .corner_radius(CornerRadius::same(16))
                    .inner_margin(Margin::symmetric(12, 6))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 7.0;

                            // Glowing status dot
                            let (dot_rect, _) =
                                ui.allocate_exact_size(Vec2::new(10.0, 14.0), Sense::hover());
                            paint_glow_dot(ui.painter(), dot_rect.center(), 4.2, eye_col);

                            // State label
                            ui.label(
                                egui::RichText::new(rig.state_name.to_uppercase())
                                    .size(12.0)
                                    .color(TEXT_MAIN),
                            );

                            // Optional detail
                            if !ui_state.status_detail.is_empty() {
                                let detail: String =
                                    ui_state.status_detail.chars().take(18).collect();
                                ui.label(egui::RichText::new(detail).size(11.0).color(TEXT_MUTED));
                            }

                            // LIVE bordered badge pill
                            egui::Frame::new()
                                .fill(live_green_bg())
                                .stroke(Stroke::new(1.0, live_green_border()))
                                .corner_radius(CornerRadius::same(10))
                                .inner_margin(Margin::symmetric(6, 1))
                                .show(ui, |ui| {
                                    ui.label(
                                        egui::RichText::new("LIVE")
                                            .font(FontId::new(10.0, semibold_family()))
                                            .color(LIVE_GREEN),
                                    );
                                });

                            // Vertical divider before FPS
                            let (div_rect, _) =
                                ui.allocate_exact_size(Vec2::new(2.0, 12.0), Sense::hover());
                            ui.painter().line_segment(
                                [
                                    Pos2::new(div_rect.center().x, div_rect.min.y),
                                    Pos2::new(div_rect.center().x, div_rect.max.y),
                                ],
                                Stroke::new(1.0, panel_border()),
                            );

                            // Muted FPS readout
                            ui.label(
                                egui::RichText::new(format!("{} fps", ui_state.fps_display))
                                    .size(11.5)
                                    .color(TEXT_MUTED),
                            );
                        });
                    });
            });
        ui_state.interactive_rects.push(pill_area.response.rect.expand(3.0));

        // Right-side scrollable HUD panel (stretches dynamically from top: 56px to bottom: 14px)
        let panel_outer_w = (screen.width() - 28.0).min(286.0).max(152.0);
        let pad_x = 14i8;
        let pad_y = 14i8;
        let panel_inner_w = (panel_outer_w - (pad_x as f32 * 2.0)).max(124.0);
        let panel_outer_h = (screen.height() - 56.0 - 14.0).max(168.0);
        let scroll_h = (panel_outer_h - (pad_y as f32 * 2.0)).max(140.0);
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
                    .fill(panel_bg())
                    .stroke(Stroke::new(1.0, panel_border()))
                    .corner_radius(CornerRadius::same(14))
                    .inner_margin(Margin::symmetric(pad_x, pad_y))
                    .show(ui, |ui| {
                        ui.set_min_size(Vec2::new(panel_inner_w, scroll_h));
                        ui.set_max_size(Vec2::new(panel_inner_w, scroll_h));
                        egui::ScrollArea::vertical()
                            .min_scrolled_height(scroll_h)
                            .max_height(scroll_h)
                            .auto_shrink([false, false])
                            .show(ui, |ui| {
                                ui.spacing_mut().item_spacing = Vec2::new(6.0, 6.0);

                                // ---- 1. Language Bar ----
                                ui.horizontal(|ui| {
                                    section_title_text(ui, t("Language", "언어"), ko);
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        ui.spacing_mut().item_spacing.x = 4.0;
                                        if mini_btn(ui, "한국어", ko).clicked() {
                                            actions.push(UiAction::SetLang("ko".to_string()));
                                        }
                                        if mini_btn(ui, "EN", !ko).clicked() {
                                            actions.push(UiAction::SetLang("en".to_string()));
                                        }
                                    });
                                });
                                ui.add_space(2.0);
                                let (div_r, _) = ui.allocate_exact_size(
                                    Vec2::new(ui.available_width(), 1.0),
                                    Sense::hover(),
                                );
                                ui.painter()
                                    .rect_filled(div_r, CornerRadius::ZERO, divider_col());
                                ui.add_space(8.0);

                                // ---- 2. Antigravity State ----
                                ui.horizontal(|ui| {
                                    section_title_text(
                                        ui,
                                        t("Antigravity State", "Antigravity 상태"),
                                        ko,
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if mini_btn(ui, t("Blink", "깜빡임"), false).clicked() {
                                            actions.push(UiAction::TriggerBlink);
                                        }
                                    });
                                });
                                ui.add_space(2.0);

                                let state_lbl = |k: &str, fallback: &str| -> String {
                                    if !ko {
                                        return fallback.to_string();
                                    }
                                    match k {
                                        "idle" => "대기",
                                        "drowsy" => "졸림",
                                        "sleeping" => "수면",
                                        "thinking" => "생각 중",
                                        "working" => "작업 중",
                                        "waiting" => "확인 대기",
                                        "responding" => "응답 중",
                                        "done" => "완료",
                                        "error" => "오류",
                                        _ => fallback,
                                    }
                                    .to_string()
                                };

                                // Rest state 3-column row (Idle / Drowsy / Sleeping)
                                let rest_keys = ["idle", "drowsy", "sleeping"];
                                let rest_labels: Vec<(String, Color32, bool)> = rest_keys
                                    .iter()
                                    .map(|&k| {
                                        let st = rig.manifest.states.get(k);
                                        let lbl = state_lbl(
                                            k,
                                            st.map(|s| s.label.as_str()).unwrap_or(k),
                                        );
                                        let col = st
                                            .map(|s| rgb_f32_to_color32(s.eye_color))
                                            .unwrap_or(ACCENT);
                                        (lbl, col, rig.state_name == k)
                                    })
                                    .collect();
                                let rest_specs: Vec<ChipSpec<'_>> = rest_labels
                                    .iter()
                                    .map(|(lbl, col, active)| ChipSpec {
                                        label: lbl.as_str(),
                                        active: *active,
                                        dot: Some(*col),
                                        font_size: 11.5,
                                        danger: false,
                                        play_icon: false,
                                        tooltip: None,
                                    })
                                    .collect();
                                if let Some(idx) = chip_row_clicked(ui, 30.0, &rest_specs) {
                                    actions.push(UiAction::SetState(
                                        rest_keys[idx].to_string(),
                                        true,
                                    ));
                                }

                                // Active state 2-column grid (3 rows x 2 cols)
                                let active_rows = [
                                    ["thinking", "working"],
                                    ["waiting", "responding"],
                                    ["done", "error"],
                                ];
                                for pair in active_rows {
                                    let row_data: Vec<(String, Color32, bool)> = pair
                                        .iter()
                                        .map(|&k| {
                                            let st = rig.manifest.states.get(k);
                                            let lbl = state_lbl(
                                                k,
                                                st.map(|s| s.label.as_str()).unwrap_or(k),
                                            );
                                            let col = st
                                                .map(|s| rgb_f32_to_color32(s.eye_color))
                                                .unwrap_or(ACCENT);
                                            (lbl, col, rig.state_name == k)
                                        })
                                        .collect();
                                    let specs: Vec<ChipSpec<'_>> = row_data
                                        .iter()
                                        .map(|(lbl, col, active)| ChipSpec {
                                            label: lbl.as_str(),
                                            active: *active,
                                            dot: Some(*col),
                                            font_size: 12.0,
                                            danger: false,
                                            play_icon: false,
                                            tooltip: None,
                                        })
                                        .collect();
                                    if let Some(idx) = chip_row_clicked(ui, 30.0, &specs) {
                                        actions.push(UiAction::SetState(
                                            pair[idx].to_string(),
                                            true,
                                        ));
                                    }
                                }
                                ui.add_space(8.0);

                                // ---- 3. Controls & Shortcuts Collapsible Card ----
                                collapsible_card(
                                    ui,
                                    &mut ui_state.open_controls,
                                    t("Controls & Shortcuts", "조작법 및 단축키"),
                                    ko,
                                    |ui| {
                                        let rows = [
                                            (
                                                t("Click / Drag", "클릭 / 드래그"),
                                                t("Poke, rub, or pet", "찌르기 · 문지르기 · 쓰다듬기"),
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
                                                t("HUD · States · Lock", "HUD · 상태 전환 · 잠금"),
                                            ),
                                        ];
                                        for (k, d) in rows {
                                            ui.horizontal(|ui| {
                                                egui::Frame::new()
                                                    .fill(Color32::from_rgba_unmultiplied(
                                                        44, 230, 255, 28,
                                                    ))
                                                    .stroke(Stroke::new(
                                                        1.0,
                                                        Color32::from_rgba_unmultiplied(
                                                            44, 230, 255, 72,
                                                        ),
                                                    ))
                                                    .corner_radius(CornerRadius::same(5))
                                                    .inner_margin(Margin::symmetric(5, 1))
                                                    .show(ui, |ui| {
                                                        ui.label(
                                                            egui::RichText::new(k)
                                                                .monospace()
                                                                .size(9.8)
                                                                .color(Color32::from_rgb(
                                                                    139, 246, 255,
                                                                )),
                                                        );
                                                    });
                                                ui.with_layout(
                                                    Layout::right_to_left(Align::Center),
                                                    |ui| {
                                                        ui.label(
                                                            egui::RichText::new(d)
                                                                .size(10.5)
                                                                .color(TEXT_MUTED),
                                                        );
                                                    },
                                                );
                                            });
                                        }
                                    },
                                );
                                ui.add_space(8.0);

                                // ---- 4. Character Variant ----
                                ui.horizontal(|ui| {
                                    section_title_text(
                                        ui,
                                        t("Character Variant", "캐릭터 스킨"),
                                        ko,
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        ui.spacing_mut().item_spacing.x = 4.0;
                                        if mini_btn(ui, t("Folder", "폴더"), false)
                                            .on_hover_text(t(
                                                "Open Skins Folder",
                                                "스킨 폴더 열기",
                                            ))
                                            .clicked()
                                        {
                                            actions.push(UiAction::OpenSkinsFolder);
                                        }
                                        if mini_refresh_btn(
                                            ui,
                                            t("Scan for installed skin packs", "설치된 스킨 다시 스캔"),
                                        )
                                        .clicked()
                                        {
                                            actions.push(UiAction::ReloadSkins);
                                        }
                                    });
                                });
                                ui.add_space(2.0);

                                let mut variant_entries: Vec<(&str, &str)> =
                                    vec![("standard", "standard")];
                                for s in external_skins {
                                    variant_entries.push((s.id.as_str(), s.label.as_str()));
                                }
                                for chunk in variant_entries.chunks(2) {
                                    let specs: Vec<ChipSpec<'_>> = chunk
                                        .iter()
                                        .map(|(id, lbl)| {
                                            ChipSpec::simple(lbl, ui_state.current_variant == *id)
                                        })
                                        .collect();
                                    if let Some(idx) = chip_row_clicked(ui, 30.0, &specs) {
                                        actions.push(UiAction::SetVariant(
                                            chunk[idx].0.to_string(),
                                        ));
                                    }
                                }
                                ui.add_space(8.0);

                                // ---- 5. Camera Framing ----
                                ui.horizontal(|ui| {
                                    section_title_text(
                                        ui,
                                        t("Camera Framing", "카메라 구도"),
                                        ko,
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if mini_btn(ui, t("Reset", "초기화"), false)
                                            .on_hover_text(t(
                                                "Reset camera pan and zoom",
                                                "카메라 위치/배율 초기화",
                                            ))
                                            .clicked()
                                        {
                                            actions.push(UiAction::ResetView);
                                        }
                                    });
                                });
                                ui.add_space(2.0);

                                let cam_keys = ["full", "upper", "face"];
                                let cam_specs = [
                                    ChipSpec::simple(
                                        t("Full Body", "전신"),
                                        ui_state.current_cam == "full",
                                    ),
                                    ChipSpec::simple(
                                        t("Upper Body", "상반신"),
                                        ui_state.current_cam == "upper",
                                    ),
                                    ChipSpec::simple(
                                        t("Face Focus", "얼굴 확대"),
                                        ui_state.current_cam == "face",
                                    ),
                                ];
                                if let Some(idx) =
                                    chip_row_clicked(ui, if ko { 32.0 } else { 38.0 }, &cam_specs)
                                {
                                    actions
                                        .push(UiAction::SetCamera(cam_keys[idx].to_string()));
                                }

                                let nav_specs = [
                                    ChipSpec::simple(
                                        t("Pan View", "시점 이동"),
                                        ui_state.pan_view_mode,
                                    ),
                                    ChipSpec::simple(
                                        t("Move / Resize", "창 이동/크기"),
                                        ui_state.move_unlocked,
                                    ),
                                ];
                                if let Some(idx) = chip_row_clicked(ui, 30.0, &nav_specs) {
                                    if idx == 0 {
                                        actions.push(UiAction::TogglePanView);
                                    } else {
                                        actions.push(UiAction::ToggleMoveUnlocked);
                                    }
                                }
                                ui.add_space(8.0);

                                // ---- 6. Sound Effects (SFX) ----
                                section_title_text(
                                    ui,
                                    t("Sound Effects (SFX)", "효과음 (SFX)"),
                                    ko,
                                );
                                ui.add_space(2.0);

                                let sfx_modes = [SfxMode::Mute, SfxMode::Alerts, SfxMode::All];
                                let sfx_specs = [
                                    ChipSpec::simple(
                                        t("Mute", "음소거"),
                                        ui_state.sfx_mode == SfxMode::Mute,
                                    ),
                                    ChipSpec::simple(
                                        t("Alerts", "알림만"),
                                        ui_state.sfx_mode == SfxMode::Alerts,
                                    ),
                                    ChipSpec::simple(
                                        t("All", "전체"),
                                        ui_state.sfx_mode == SfxMode::All,
                                    ),
                                ];
                                if let Some(idx) = chip_row_clicked(ui, 30.0, &sfx_specs) {
                                    actions.push(UiAction::SetSfxMode(sfx_modes[idx]));
                                }
                                ui.add_space(2.0);
                                let mut vol = ui_state.sfx_volume;
                                let vol_txt = format!("{}%", (vol * 100.0).round() as i32);
                                if labeled_slider(
                                    ui,
                                    t("SFX Volume", "효과음 볼륨"),
                                    &vol_txt,
                                    &mut vol,
                                    0.0..=1.0,
                                ) {
                                    actions.push(UiAction::SetSfxVolume(vol));
                                }
                                ui.add_space(8.0);

                                // ---- 7. Backdrop & Performance ----
                                collapsible_card(
                                    ui,
                                    &mut ui_state.open_display_perf,
                                    t("Backdrop & Performance", "배경 및 성능"),
                                    ko,
                                    |ui| {
                                        let bg_keys = ["studio", "checker", "transparent"];
                                        let bg_specs = [
                                            ChipSpec {
                                                font_size: 10.6,
                                                ..ChipSpec::simple(
                                                    t("Studio", "스튜디오"),
                                                    ui_state.backdrop == "studio",
                                                )
                                            },
                                            ChipSpec {
                                                font_size: 10.6,
                                                ..ChipSpec::simple(
                                                    t("Alpha Grid", "체커보드"),
                                                    ui_state.backdrop == "checker",
                                                )
                                            },
                                            ChipSpec {
                                                font_size: 10.6,
                                                ..ChipSpec::simple(
                                                    t("Transparent", "투명 배경"),
                                                    ui_state.backdrop == "transparent",
                                                )
                                            },
                                        ];
                                        if let Some(idx) =
                                            chip_row_clicked(ui, 30.0, &bg_specs)
                                        {
                                            actions.push(UiAction::SetBackdrop(
                                                bg_keys[idx].to_string(),
                                            ));
                                        }
                                        let fps_specs = [
                                            ChipSpec::simple("60 fps", ui_state.target_fps >= 60),
                                            ChipSpec::simple(
                                                t("30 fps Eco", "30 fps 절전"),
                                                ui_state.target_fps <= 30,
                                            ),
                                        ];
                                        if let Some(idx) =
                                            chip_row_clicked(ui, 30.0, &fps_specs)
                                        {
                                            actions.push(UiAction::SetFpsCap(if idx == 0 {
                                                60
                                            } else {
                                                30
                                            }));
                                        }
                                    },
                                );
                                ui.add_space(6.0);

                                // ---- 8. Companion Tests ----
                                collapsible_card(
                                    ui,
                                    &mut ui_state.open_tests,
                                    t("Companion Tests", "테스트 기능"),
                                    ko,
                                    |ui| {
                                        let test_specs = [
                                            ChipSpec {
                                                label: t("Bubble", "말풍선"),
                                                active: false,
                                                dot: None,
                                                font_size: 10.6,
                                                danger: false,
                                                play_icon: true,
                                                tooltip: Some(t(
                                                    "Trigger one-shot sample speech bubble",
                                                    "샘플 말풍선 출력",
                                                )),
                                            },
                                            ChipSpec {
                                                font_size: 10.6,
                                                ..ChipSpec::simple(
                                                    t("Heat T1", "과열 1단계"),
                                                    rig.overheat_tier == 1,
                                                )
                                            },
                                            ChipSpec {
                                                font_size: 10.6,
                                                ..ChipSpec::simple(
                                                    t("Heat T2", "과열 2단계"),
                                                    rig.overheat_tier == 2,
                                                )
                                            },
                                        ];
                                        if let Some(idx) =
                                            chip_row_clicked(ui, 30.0, &test_specs)
                                        {
                                            match idx {
                                                0 => actions.push(UiAction::TestBubble),
                                                1 => actions.push(UiAction::ToggleHeat(1)),
                                                _ => actions.push(UiAction::ToggleHeat(2)),
                                            }
                                        }
                                    },
                                );
                                ui.add_space(6.0);

                                // ---- 9. Manual Rig Overrides ----
                                collapsible_card(
                                    ui,
                                    &mut ui_state.open_manual_rig,
                                    t("Manual Rig Overrides", "수동 리깅 조정"),
                                    ko,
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
                                                    if mini_btn(
                                                        ui,
                                                        t("Auto Reset", "자동 복원"),
                                                        false,
                                                    )
                                                    .clicked()
                                                    {
                                                        actions
                                                            .push(UiAction::AutoResetOverrides);
                                                    }
                                                },
                                            );
                                        });
                                        ui.add_space(2.0);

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
                                        let sm_txt = format!("{}%", (sm * 100.0).round() as i32);
                                        let c1 = labeled_slider(
                                            ui,
                                            t("Suit Soften", "슈트 부드러움"),
                                            &sm_txt,
                                            &mut sm,
                                            0.0..=1.0,
                                        );
                                        let mut pt = ui_state.suit_pattern;
                                        let pt_txt = format!("{}%", (pt * 100.0).round() as i32);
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

                                // ---- 10. Footer Quit App ----
                                ui.add_space(10.0);
                                let quit_spec = ChipSpec {
                                    label: t("Quit App", "앱 종료"),
                                    active: false,
                                    dot: None,
                                    font_size: 12.0,
                                    danger: true,
                                    play_icon: false,
                                    tooltip: Some(t(
                                        "Exit Mecha-Shark Companion",
                                        "메카-샤크 컴패니언 종료",
                                    )),
                                };
                                if chip_button(ui, ui.available_width(), 32.0, &quit_spec).clicked()
                                {
                                    actions.push(UiAction::QuitApp);
                                }
                            });
                    });
            });
        ui_state.interactive_rects.push(panel_area.response.rect.expand(4.0));

        // Bottom-right corner L-bracket resize grip while HUD is open (matching CSS `.resize-handle[data-dir="SouthEast"]`)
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
                let col = Color32::from_rgba_unmultiplied(44, 230, 255, 200);
                let br = Pos2::new(rect.max.x - 4.0, rect.max.y - 4.0);
                painter.line_segment([Pos2::new(br.x - 10.0, br.y), br], Stroke::new(2.0, col));
                painter.line_segment([Pos2::new(br.x, br.y - 10.0), br], Stroke::new(2.0, col));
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

        let skins = vec![ExternalSkin {
            id: "variation".to_string(),
            label: "variation".to_string(),
            layers: std::collections::BTreeMap::new(),
        }];

        for lang in ["en", "ko"] {
            let mut ui_state = UiState::default();
            ui_state.lang = lang.to_string();
            ui_state.hud_open = true;
            ui_state.move_unlocked = true;
            ui_state.open_controls = true;
            ui_state.open_display_perf = true;
            ui_state.open_tests = true;
            ui_state.open_manual_rig = true;
            ui_state.bubbles.push_single("Test bubble message", ACCENT, false, false, 5.0);

            let mut raw = egui::RawInput::default();
            raw.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(420.0, 540.0)));
            let mut output = ctx.run_ui(raw, |ctx| {
                let _ = build_overlay_ui(ctx, &mut ui_state, &mut rig, &skins);
            });
            output.textures_delta.clear();
            assert!(!output.shapes.is_empty(), "expected painted egui shapes for {lang}");
            assert!(
                ui_state.interactive_rects.len() >= 5,
                "expected bubble + move banner + gear + status pill + panel + grip rects"
            );
        }

        // Verify HUD panel height grows when the window becomes taller
        let mut ui_state = UiState::default();
        ui_state.hud_open = true;
        let mut measure_panel_h = |win_h: f32| -> f32 {
            let mut raw = egui::RawInput::default();
            raw.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(420.0, win_h)));
            let mut out = ctx.run_ui(raw, |ctx| {
                let _ = build_overlay_ui(ctx, &mut ui_state, &mut rig, &skins);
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
