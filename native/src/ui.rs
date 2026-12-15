//! `egui` overlay UI: high-contrast cyan gear toggle, stacked typewriter speech bubbles
//! (with in-place status pill updates & 90s deduplication), move/resize banner, and
//! collapsible HUD matching `viewer/index.html`.

use crate::rig::RigController;
use crate::sfx::SfxMode;
use crate::skins::ExternalSkin;
use egui::{Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Pos2, Rect, Stroke, Vec2};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

const MAX_STACK_BUBBLES: usize = 3;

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

    pub fn push_single(&mut self, text: &str, accent: Color32, is_status: bool, is_waiting: bool, duration_sec: f32) {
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
            if let Some(existing) = self.active.iter_mut().find(|b| b.is_waiting && b.full_text == clean) {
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
            && self.last_batch_at.map(|t| now.duration_since(t).as_secs_f32() < 60.0).unwrap_or(false)
        {
            return;
        }

        self.recent_heads.retain(|_, ts| now.duration_since(*ts).as_secs_f32() <= 90.0);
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
        self.active.retain(|b| now.duration_since(b.created_at).as_secs_f32() < b.duration_sec);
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
        }
    }
}

/// Configure crisp dark glassmorphic visuals and load Windows Malgun Gothic for Korean text.
pub fn configure_egui_style_and_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    #[cfg(windows)]
    {
        for path in [
            "C:\\Windows\\Fonts\\malgun.ttf",
            "C:\\Windows\\Fonts\\malgunsl.ttf",
            "C:\\Windows\\Fonts\\gulim.ttc",
        ] {
            if let Ok(bytes) = std::fs::read(path) {
                fonts.font_data.insert("korean_ui".to_string(), Arc::new(FontData::from_owned(bytes)));
                fonts.families.entry(FontFamily::Proportional).or_default().insert(0, "korean_ui".to_string());
                fonts.families.entry(FontFamily::Monospace).or_default().push("korean_ui".to_string());
                break;
            }
        }
    }
    ctx.set_fonts(fonts);

    let mut visuals = egui::Visuals::dark();
    visuals.window_fill = Color32::from_rgba_unmultiplied(10, 16, 28, 224);
    visuals.panel_fill = Color32::from_rgba_unmultiplied(10, 16, 28, 224);
    visuals.window_stroke = Stroke::new(1.0, Color32::from_rgba_unmultiplied(56, 189, 248, 80));
    visuals.window_corner_radius = CornerRadius::same(12);
    visuals.widgets.inactive.bg_fill = Color32::from_rgba_unmultiplied(24, 34, 52, 210);
    visuals.widgets.hovered.bg_fill = Color32::from_rgba_unmultiplied(36, 56, 86, 235);
    visuals.widgets.active.bg_fill = Color32::from_rgba_unmultiplied(20, 140, 180, 245);
    ctx.set_visuals(visuals);
}

pub fn rgb_f32_to_color32(c: [f32; 3]) -> Color32 {
    Color32::from_rgb(
        (c[0].clamp(0.0, 1.0) * 255.0).round() as u8,
        (c[1].clamp(0.0, 1.0) * 255.0).round() as u8,
        (c[2].clamp(0.0, 1.0) * 255.0).round() as u8,
    )
}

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

    // 1. Stacked floating speech bubbles near top-center
    if !ui_state.bubbles.active.is_empty() {
        let mut dismiss_idx: Option<usize> = None;
        let area = egui::Area::new(egui::Id::new("bubble_stack"))
            .anchor(egui::Align2::CENTER_TOP, Vec2::new(0.0, 14.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.set_max_width((screen.width() - 44.0).clamp(160.0, 320.0));
                ui.vertical_centered(|ui| {
                    for (idx, b) in ui_state.bubbles.active.iter().enumerate() {
                        let shown: String = b.full_text.chars().take(b.revealed_chars).collect();
                        let bg = if b.is_status {
                            Color32::from_rgba_unmultiplied(12, 20, 34, 215)
                        } else {
                            Color32::from_rgba_unmultiplied(12, 19, 32, 236)
                        };
                        let resp = egui::Frame::new()
                            .fill(bg)
                            .stroke(Stroke::new(1.5, b.accent))
                            .corner_radius(CornerRadius::same(10))
                            .inner_margin(egui::Margin::symmetric(10, 6))
                            .show(ui, |ui| {
                                ui.add(
                                    egui::Label::new(
                                        egui::RichText::new(shown)
                                            .size(if b.is_status { 11.5 } else { 12.5 })
                                            .color(Color32::from_rgb(235, 244, 255)),
                                    )
                                    .wrap(),
                                )
                            })
                            .response;
                        if resp.interact(egui::Sense::click()).clicked() {
                            dismiss_idx = Some(idx);
                        }
                        ui.add_space(4.0);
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

    let ko = ui_state.lang == "ko";
    let t = |en: &'static str, k: &'static str| if ko { k } else { en };

    // 2. Move / Resize banner when unlocked
    if ui_state.move_unlocked {
        let area = egui::Area::new(egui::Id::new("move_banner"))
            .anchor(egui::Align2::CENTER_BOTTOM, Vec2::new(0.0, -10.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                let resp = egui::Frame::new()
                    .fill(Color32::from_rgba_unmultiplied(8, 28, 42, 235))
                    .stroke(Stroke::new(1.5, Color32::from_rgb(56, 189, 248)))
                    .corner_radius(CornerRadius::same(8))
                    .inner_margin(egui::Margin::symmetric(10, 5))
                    .show(ui, |ui| {
                        ui.label(
                            egui::RichText::new(t(
                                "MOVE / RESIZE: Drag body or corners (Esc to lock)",
                                "이동 / 크기 조절: 본체나 모서리 드래그 (Esc 잠금)",
                            ))
                            .size(11.0)
                            .color(Color32::from_rgb(186, 230, 253)),
                        );
                    })
                    .response;
                if resp.interact(egui::Sense::drag()).drag_started() {
                    actions.push(UiAction::StartWindowDrag);
                }
            });
        ui_state.interactive_rects.push(area.response.rect.expand(4.0));
    }

    // 3. High-contrast cyan gear HUD toggle button (always visible at top-right)
    let gear_area = egui::Area::new(egui::Id::new("hud_gear"))
        .anchor(egui::Align2::RIGHT_TOP, Vec2::new(-10.0, 10.0))
        .order(egui::Order::Foreground)
        .show(ctx, |ui| {
            let btn = egui::Button::new(
                egui::RichText::new("⚙")
                    .size(16.0)
                    .color(Color32::from_rgb(125, 240, 255)),
            )
            .fill(Color32::from_rgba_unmultiplied(10, 22, 38, if ui_state.hud_open { 235 } else { 195 }))
            .stroke(Stroke::new(1.5, Color32::from_rgb(56, 210, 255)))
            .corner_radius(CornerRadius::same(8))
            .min_size(Vec2::new(30.0, 30.0));
            if ui.add(btn).on_hover_text("Toggle HUD (H)").clicked() {
                ui_state.hud_open = !ui_state.hud_open;
            }
        });
    ui_state.interactive_rects.push(gear_area.response.rect.expand(4.0));

    // 4. Collapsible HUD Control Panel + Status Pill + SE Resize Grip
    if ui_state.hud_open {
        let eye_col = rig
            .manifest
            .states
            .get(&rig.state_name)
            .map(|s| rgb_f32_to_color32(s.eye_color))
            .unwrap_or(Color32::from_rgb(44, 230, 255));

        // Top-left status pill
        let pill_area = egui::Area::new(egui::Id::new("status_pill"))
            .anchor(egui::Align2::LEFT_TOP, Vec2::new(10.0, 10.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(Color32::from_rgba_unmultiplied(10, 18, 32, 220))
                    .stroke(Stroke::new(1.0, Color32::from_rgba_unmultiplied(56, 189, 248, 100)))
                    .corner_radius(CornerRadius::same(12))
                    .inner_margin(egui::Margin::symmetric(10, 5))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.label(egui::RichText::new("●").color(eye_col).size(11.0));
                            ui.label(
                                egui::RichText::new(rig.state_name.to_uppercase())
                                    .strong()
                                    .size(11.5)
                                    .color(Color32::WHITE),
                            );
                            if !ui_state.status_detail.is_empty() {
                                ui.label(
                                    egui::RichText::new(format!("· {}", ui_state.status_detail))
                                        .size(10.5)
                                        .color(Color32::from_rgb(160, 195, 225)),
                                );
                            }
                            ui.label(
                                egui::RichText::new(format!("LIVE · {} fps", ui_state.fps_display))
                                    .size(10.0)
                                    .color(Color32::from_rgb(80, 230, 175)),
                            );
                        });
                    });
            });
        ui_state.interactive_rects.push(pill_area.response.rect.expand(3.0));

        // Right-side scrollable HUD panel
        let panel_w = (screen.width() - 28.0).clamp(210.0, 272.0);
        let panel_max_h = (screen.height() - 62.0).max(160.0);
        let panel_area = egui::Area::new(egui::Id::new("hud_panel"))
            .anchor(egui::Align2::RIGHT_TOP, Vec2::new(-10.0, 46.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(Color32::from_rgba_unmultiplied(10, 16, 28, 232))
                    .stroke(Stroke::new(1.0, Color32::from_rgba_unmultiplied(56, 189, 248, 100)))
                    .corner_radius(CornerRadius::same(12))
                    .inner_margin(egui::Margin::same(10))
                    .show(ui, |ui| {
                        ui.set_width(panel_w);
                        egui::ScrollArea::vertical()
                            .max_height(panel_max_h)
                            .auto_shrink([false, true])
                            .show(ui, |ui| {
                                // Language Switcher (EN default / KO)
                                ui.horizontal(|ui| {
                                    ui.label(egui::RichText::new(t("Language", "언어")).strong().size(11.5));
                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                        if ui.selectable_label(ko, "한국어").clicked() {
                                            actions.push(UiAction::SetLang("ko".to_string()));
                                        }
                                        if ui.selectable_label(!ko, "EN").clicked() {
                                            actions.push(UiAction::SetLang("en".to_string()));
                                        }
                                    });
                                });
                                ui.separator();

                                // States
                                ui.horizontal(|ui| {
                                    ui.label(egui::RichText::new(t("Antigravity State", "Antigravity 상태")).strong().size(11.5));
                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                        if ui.small_button(t("Blink", "깜빡임")).clicked() {
                                            actions.push(UiAction::TriggerBlink);
                                        }
                                    });
                                });
                                let state_lbl = |k: &str, fallback: &str| -> String {
                                    if !ko { return fallback.to_string(); }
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
                                    }.to_string()
                                };
                                ui.horizontal_wrapped(|ui| {
                                    for key in ["idle", "drowsy", "sleeping"] {
                                        if let Some(st) = rig.manifest.states.get(key) {
                                            let active = rig.state_name == key;
                                            if ui.selectable_label(active, state_lbl(key, &st.label)).clicked() {
                                                actions.push(UiAction::SetState(key.to_string(), true));
                                            }
                                        }
                                    }
                                });
                                ui.horizontal_wrapped(|ui| {
                                    for key in ["thinking", "working", "waiting", "responding", "done", "error"] {
                                        if let Some(st) = rig.manifest.states.get(key) {
                                            let active = rig.state_name == key;
                                            if ui.selectable_label(active, state_lbl(key, &st.label)).clicked() {
                                                actions.push(UiAction::SetState(key.to_string(), true));
                                            }
                                        }
                                    }
                                });
                                ui.separator();

                                // Prominent Collapsible Controls & Shortcuts near top of HUD
                                egui::CollapsingHeader::new(
                                    egui::RichText::new(t("Controls & Shortcuts", "조작법 및 단축키"))
                                        .strong()
                                        .size(11.5)
                                        .color(Color32::from_rgb(139, 246, 255)),
                                )
                                .default_open(false)
                                .show(ui, |ui| {
                                    let rows = [
                                        (t("Click / Drag", "클릭 / 드래그"), t("Poke, rub, or pet", "찌르기 · 문지르기 · 쓰다듬기")),
                                        (t("Right / Ctrl+Drag", "우클릭 / Ctrl+드래그"), t("Pan viewpoint", "시점 이동 (팬)")),
                                        (t("Scroll", "마우스 휠"), t("Zoom viewpoint", "확대 / 축소")),
                                        (t("Shift / Alt+Drag", "Shift / Alt+드래그"), t("Move window", "창 위치 이동")),
                                        ("H · 1-9 · Esc", t("HUD · States · Lock", "HUD · 상태 전환 · 잠금")),
                                    ];
                                    for (k, d) in rows {
                                        ui.horizontal(|ui| {
                                            ui.label(egui::RichText::new(k).monospace().size(10.5).color(Color32::from_rgb(139, 246, 255)));
                                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                                ui.label(egui::RichText::new(d).size(10.5).color(Color32::from_rgb(185, 205, 224)));
                                            });
                                        });
                                    }
                                });
                                ui.separator();

                                // Variants
                                ui.horizontal(|ui| {
                                    ui.label(egui::RichText::new(t("Character Variant", "캐릭터 스킨")).strong().size(11.5));
                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                        if ui.small_button(t("Folder", "폴더")).clicked() {
                                            actions.push(UiAction::OpenSkinsFolder);
                                        }
                                        if ui.small_button("↻").clicked() {
                                            actions.push(UiAction::ReloadSkins);
                                        }
                                    });
                                });
                                ui.horizontal_wrapped(|ui| {
                                    if ui.selectable_label(ui_state.current_variant == "standard", "standard").clicked() {
                                        actions.push(UiAction::SetVariant("standard".to_string()));
                                    }
                                    for s in external_skins {
                                        if ui.selectable_label(ui_state.current_variant == s.id, &s.label).clicked() {
                                            actions.push(UiAction::SetVariant(s.id.clone()));
                                        }
                                    }
                                });
                                ui.separator();

                                // Camera Framing
                                ui.horizontal(|ui| {
                                    ui.label(egui::RichText::new(t("Camera Framing", "카메라 구도")).strong().size(11.5));
                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                        if ui.small_button(t("Reset", "초기화")).clicked() {
                                            actions.push(UiAction::ResetView);
                                        }
                                    });
                                });
                                ui.horizontal_wrapped(|ui| {
                                    for (k, lbl) in [
                                        ("full", t("Full Body", "전신")),
                                        ("upper", t("Upper Body", "상반신")),
                                        ("face", t("Face Focus", "얼굴 확대")),
                                    ] {
                                        if ui.selectable_label(ui_state.current_cam == k, lbl).clicked() {
                                            actions.push(UiAction::SetCamera(k.to_string()));
                                        }
                                    }
                                });
                                ui.horizontal(|ui| {
                                    if ui.selectable_label(ui_state.pan_view_mode, t("Pan View", "시점 이동")).clicked() {
                                        actions.push(UiAction::TogglePanView);
                                    }
                                    if ui.selectable_label(ui_state.move_unlocked, t("Move / Resize", "창 이동/크기")).clicked() {
                                        actions.push(UiAction::ToggleMoveUnlocked);
                                    }
                                });
                                ui.separator();

                                // SFX
                                ui.label(egui::RichText::new(t("Sound Effects (SFX)", "효과음 (SFX)")).strong().size(11.5));
                                ui.horizontal(|ui| {
                                    for (m, lbl) in [
                                        (SfxMode::Mute, t("Mute", "음소거")),
                                        (SfxMode::Alerts, t("Alerts", "알림만")),
                                        (SfxMode::All, t("All", "전체")),
                                    ] {
                                        if ui.selectable_label(ui_state.sfx_mode == m, lbl).clicked() {
                                            actions.push(UiAction::SetSfxMode(m));
                                        }
                                    }
                                });
                                let mut vol = ui_state.sfx_volume;
                                if ui.add(egui::Slider::new(&mut vol, 0.0..=1.0).text(t("Volume", "볼륨"))).changed() {
                                    actions.push(UiAction::SetSfxVolume(vol));
                                }
                                ui.separator();

                                // Collapsible Backdrop & Performance
                                egui::CollapsingHeader::new(t("Backdrop & Performance", "배경 및 성능")).default_open(false).show(ui, |ui| {
                                    ui.horizontal(|ui| {
                                        for (k, lbl) in [
                                            ("transparent", t("Transparent", "투명 배경")),
                                            ("studio", t("Studio", "스튜디오")),
                                            ("checker", t("Alpha Grid", "체커보드")),
                                        ] {
                                            if ui.selectable_label(ui_state.backdrop == k, lbl).clicked() {
                                                actions.push(UiAction::SetBackdrop(k.to_string()));
                                            }
                                        }
                                    });
                                    ui.horizontal(|ui| {
                                        if ui.selectable_label(ui_state.target_fps >= 60, "60 fps").clicked() {
                                            actions.push(UiAction::SetFpsCap(60));
                                        }
                                        if ui.selectable_label(ui_state.target_fps <= 30, t("30 fps Eco", "30 fps 절전")).clicked() {
                                            actions.push(UiAction::SetFpsCap(30));
                                        }
                                    });
                                });

                                // Collapsible Companion Tests
                                egui::CollapsingHeader::new(t("Companion Tests", "테스트 기능")).default_open(false).show(ui, |ui| {
                                    ui.horizontal(|ui| {
                                        if ui.button(t("Bubble ▶", "말풍선 ▶")).clicked() {
                                            actions.push(UiAction::TestBubble);
                                        }
                                        let h1 = rig.overheat_tier == 1;
                                        let h2 = rig.overheat_tier == 2;
                                        if ui.selectable_label(h1, t("Heat T1", "과열 1단계")).clicked() {
                                            actions.push(UiAction::ToggleHeat(1));
                                        }
                                        if ui.selectable_label(h2, t("Heat T2", "과열 2단계")).clicked() {
                                            actions.push(UiAction::ToggleHeat(2));
                                        }
                                    });
                                });

                                // Collapsible Manual Rig Overrides
                                egui::CollapsingHeader::new(t("Manual Rig Overrides", "수동 리깅 조정")).default_open(false).show(ui, |ui| {
                                    if ui.small_button(t("Auto Reset", "자동 복원")).clicked() {
                                        actions.push(UiAction::AutoResetOverrides);
                                    }
                                    let mut gx = rig.overrides.gaze_x.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut gx, -1.0..=1.0).text(t("Gaze X", "시선 X"))).changed() {
                                        rig.overrides.gaze_x = Some(gx);
                                    }
                                    let mut gy = rig.overrides.gaze_y.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut gy, -1.0..=1.0).text(t("Gaze Y", "시선 Y"))).changed() {
                                        rig.overrides.gaze_y = Some(gy);
                                    }
                                    let mut bl = rig.overrides.blink.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut bl, 0.0..=1.0).text(t("Blink", "눈꺼풀"))).changed() {
                                        rig.overrides.blink = Some(bl);
                                    }
                                    let mut jw = rig.overrides.jaw.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut jw, 0.0..=1.0).text(t("Jaw Open", "입 벌림"))).changed() {
                                        rig.overrides.jaw = Some(jw);
                                    }
                                    let mut br = rig.overrides.brow.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut br, -1.0..=1.0).text(t("Brow", "눈썹 각도"))).changed() {
                                        rig.overrides.brow = Some(br);
                                    }
                                    let mut tl = rig.overrides.head_tilt.unwrap_or(0.0);
                                    if ui.add(egui::Slider::new(&mut tl, -0.22..=0.22).text(t("Head Tilt", "고개 기울기"))).changed() {
                                        rig.overrides.head_tilt = Some(tl);
                                    }
                                    ui.add(egui::Slider::new(&mut rig.overrides.physics_strength, 0.0..=1.6).text(t("Physics", "물리 강도")));
                                    ui.add(egui::Slider::new(&mut rig.overrides.eye_glow, 0.4..=2.0).text(t("Eye Glow", "눈 발광")));

                                    let mut sm = ui_state.suit_smooth;
                                    let mut pt = ui_state.suit_pattern;
                                    let c1 = ui.add(egui::Slider::new(&mut sm, 0.0..=1.0).text(t("Suit Soften", "슈트 부드러움"))).changed();
                                    let c2 = ui.add(egui::Slider::new(&mut pt, 0.0..=1.0).text(t("Suit Pattern", "슈트 패턴"))).changed();
                                    if c1 || c2 {
                                        actions.push(UiAction::SetSuitFinish(sm, pt));
                                    }
                                });

                                ui.separator();
                                ui.with_layout(egui::Layout::top_down_justified(egui::Align::Center), |ui| {
                                    let quit_btn = egui::Button::new(
                                        egui::RichText::new(t("Quit App", "앱 종료")).color(Color32::from_rgb(255, 190, 190)),
                                    )
                                    .fill(Color32::from_rgba_unmultiplied(120, 28, 36, 210))
                                    .stroke(Stroke::new(1.0, Color32::from_rgb(239, 68, 68)));
                                    if ui.add(quit_btn).clicked() {
                                        actions.push(UiAction::QuitApp);
                                    }
                                });
                            });
                    });
            });
        ui_state.interactive_rects.push(panel_area.response.rect.expand(4.0));

        // Bottom-right corner resize grip while HUD is open
        let grip_rect = Rect::from_min_max(
            Pos2::new(screen.max.x - 18.0, screen.max.y - 18.0),
            Pos2::new(screen.max.x - 2.0, screen.max.y - 2.0),
        );
        let grip_area = egui::Area::new(egui::Id::new("se_grip"))
            .fixed_pos(grip_rect.min)
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                let (rect, resp) = ui.allocate_exact_size(Vec2::new(16.0, 16.0), egui::Sense::drag());
                let painter = ui.painter();
                let col = Color32::from_rgb(56, 210, 255);
                painter.line_segment([Pos2::new(rect.min.x + 4.0, rect.max.y - 2.0), Pos2::new(rect.max.x - 2.0, rect.min.y + 4.0)], Stroke::new(1.5, col));
                painter.line_segment([Pos2::new(rect.min.x + 9.0, rect.max.y - 2.0), Pos2::new(rect.max.x - 2.0, rect.min.y + 9.0)], Stroke::new(1.5, col));
                if resp.drag_started() {
                    actions.push(UiAction::StartResizeSe);
                }
            });
        ui_state.interactive_rects.push(grip_area.response.rect.expand(4.0));
    }

    actions
}
