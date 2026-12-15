//! Native `winit` + `wgpu` + `egui` + `tray-icon` desktop overlay application loop.

use crate::bridge::{spawn_http_bridge, spawn_transcript_watcher, StateHub, WidgetStateSnapshot};
use crate::hook;
use crate::manifest::{embedded_manifest_json, embedded_tray_icon_png, Manifest};
use crate::platform::{
    self, append_app_log, get_global_cursor_pos, hwnd_from_window, is_autostart_enabled,
    load_prefs, open_skins_folder, primary_work_area, save_prefs, set_autostart_enabled,
    set_window_all_desktops, set_window_click_through, spawn_skins_watcher, start_native_resize,
    UserPrefs, VirtualDesktopProbe,
};
use crate::renderer::WgpuRenderer;
use crate::rig::{HitResult, LayerPose, RigController};
use crate::sfx::{SfxEngine, SfxMode};
use crate::skins::{self, ExternalSkin};
use crate::ui::{
    build_overlay_ui, configure_egui_style_and_fonts, rgb_f32_to_color32, UiAction, UiState,
};
use crate::uia_watcher;
use muda::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tray_icon::{MouseButton as TrayMouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalPosition, LogicalSize, PhysicalPosition};
use winit::event::{ElementState, Modifiers, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, NamedKey};
use winit::platform::windows::WindowAttributesExtWindows;
use winit::window::{CursorIcon, Window, WindowId, WindowLevel};

#[derive(Debug, Clone)]
pub enum AppEvent {
    BridgeState(WidgetStateSnapshot),
    SkinsChanged(Option<String>),
    TrayMenu(String),
    TrayLeftClick,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragMode {
    Poke,
    Pet,
    Rub,
    Pan,
}

struct TrayBundle {
    _tray: TrayIcon,
    variant_submenu: Submenu,
    variant_items: HashMap<String, MenuItem>,
    move_item: CheckMenuItem,
    all_desktops_item: CheckMenuItem,
    autostart_item: CheckMenuItem,
    hook_item: CheckMenuItem,
}

fn decode_tray_icon() -> tray_icon::Icon {
    let mut dec = png::Decoder::new(std::io::Cursor::new(embedded_tray_icon_png()));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().expect("valid embedded tray PNG");
    let mut buf = vec![0u8; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut buf).expect("valid tray PNG frame");
    tray_icon::Icon::from_rgba(buf[..info.buffer_size()].to_vec(), info.width, info.height)
        .expect("valid tray icon RGBA")
}

fn build_tray(prefs: &UserPrefs, skins: &[ExternalSkin]) -> Option<TrayBundle> {
    let sub_variant = Submenu::new("Character Variant", true);
    let var_std = MenuItem::with_id("var:standard", "standard", true, None);
    let _ = sub_variant.append(&var_std);

    let mut variant_items = HashMap::new();
    for s in skins {
        let mid = format!("var:{}", s.id);
        let item = MenuItem::with_id(&mid, &s.label, true, None);
        let _ = sub_variant.append(&item);
        variant_items.insert(mid, item);
    }
    let _ = sub_variant.append(&PredefinedMenuItem::separator());
    let _ = sub_variant.append(&MenuItem::with_id("skins_reload", "Reload Skins", true, None));
    let _ = sub_variant.append(&MenuItem::with_id("skins_open", "Open Skins Folder...", true, None));

    let sub_cam = Submenu::new("Camera Framing", true);
    let _ = sub_cam.append(&MenuItem::with_id("cam_full", "Full Body", true, None));
    let _ = sub_cam.append(&MenuItem::with_id("cam_upper", "Upper Body", true, None));
    let _ = sub_cam.append(&MenuItem::with_id("cam_face", "Face Focus", true, None));

    let sub_sfx = Submenu::new("Sound Effects (SFX)", true);
    let _ = sub_sfx.append(&MenuItem::with_id("sfx_mute", "Mute", true, None));
    let _ = sub_sfx.append(&MenuItem::with_id("sfx_alerts", "Alerts", true, None));
    let _ = sub_sfx.append(&MenuItem::with_id("sfx_all", "All", true, None));

    let sub_fps = Submenu::new("Performance", true);
    let _ = sub_fps.append(&MenuItem::with_id("fps_60", "60 fps Smooth", true, None));
    let _ = sub_fps.append(&MenuItem::with_id("fps_30", "30 fps Eco", true, None));

    let sub_lang = Submenu::new("Language", true);
    let _ = sub_lang.append(&MenuItem::with_id("lang_en", "English", true, None));
    let _ = sub_lang.append(&MenuItem::with_id("lang_ko", "한국어", true, None));

    let toggle_hud = MenuItem::with_id("toggle_hud", "Toggle HUD (H)", true, None);
    let move_item = CheckMenuItem::with_id("toggle_move", "Unlock Move & Resize", true, false, None);
    let all_desktops_item = CheckMenuItem::with_id(
        "toggle_all_desktops",
        "Show on All Desktops",
        true,
        prefs.all_desktops,
        None,
    );
    let reset_pos = MenuItem::with_id("reset_pos", "Reset Position & Size", true, None);

    let autostart_item = CheckMenuItem::with_id(
        "toggle_autostart",
        "Start with Windows",
        true,
        is_autostart_enabled(),
        None,
    );
    let hook_item = CheckMenuItem::with_id(
        "toggle_hook",
        "Antigravity Global Hook",
        true,
        hook::is_global_hook_installed(),
        None,
    );
    let quit = MenuItem::with_id("quit", "Quit", true, None);

    let menu = Menu::new();
    let _ = menu.append(&sub_variant);
    let _ = menu.append(&sub_cam);
    let _ = menu.append(&sub_sfx);
    let _ = menu.append(&sub_fps);
    let _ = menu.append(&sub_lang);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&toggle_hud);
    let _ = menu.append(&move_item);
    let _ = menu.append(&all_desktops_item);
    let _ = menu.append(&reset_pos);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&autostart_item);
    let _ = menu.append(&hook_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&quit);

    let tray = TrayIconBuilder::new()
        .with_icon(decode_tray_icon())
        .with_tooltip("Mecha-Shark Companion")
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .ok()?;

    Some(TrayBundle {
        _tray: tray,
        variant_submenu: sub_variant,
        variant_items,
        move_item,
        all_desktops_item,
        autostart_item,
        hook_item,
    })
}

fn position_bottom_right(window: &Window) {
    let size = window.outer_size();
    let scale = window.scale_factor().max(0.5);
    let mx = (24.0 * scale).round() as i32;
    let my = (16.0 * scale).round() as i32;
    #[cfg(windows)]
    if let Some((wx, wy, ww, wh)) = primary_work_area() {
        let px = (wx + ww - size.width as i32 - mx).max(wx);
        let py = (wy + wh - size.height as i32 - my).max(wy);
        window.set_outer_position(PhysicalPosition::new(px, py));
        return;
    }
    window.set_outer_position(LogicalPosition::new(800.0, 300.0));
}

struct NativeApp {
    proxy: EventLoopProxy<AppEvent>,
    hub: Arc<StateHub>,
    window: Option<Arc<Window>>,
    hwnd: Option<isize>,
    renderer: Option<WgpuRenderer>,
    egui_ctx: egui::Context,
    egui_winit: Option<egui_winit::State>,
    egui_renderer: Option<egui_wgpu::Renderer>,
    rig: RigController,
    poses: HashMap<String, LayerPose>,
    sfx: SfxEngine,
    ui_state: UiState,
    prefs: UserPrefs,
    external_skins: Vec<ExternalSkin>,
    tray: Option<TrayBundle>,
    #[cfg(windows)]
    vdm_probe: VirtualDesktopProbe,

    // Timing & input
    last_frame: Instant,
    last_draw: Instant,
    last_interaction: Instant,
    last_cursor_poll: Instant,
    last_desktop_poll: Instant,
    desktop_visible: bool,
    fps_frames: u32,
    fps_accum: f32,
    last_bridge_seq: u64,
    last_click_through: Option<bool>,
    bubble_test_return: Option<(Instant, String)>,

    modifiers: Modifiers,
    cursor_phys: (f32, f32),
    pointer_down: bool,
    drag_mode: Option<DragMode>,
    down_phys: (f32, f32),
    last_phys: (f32, f32),
    down_hit: Option<HitResult>,
    pet_accum_dist: f32,
    pet_accum_dx: f32,
    pet_accum_dy: f32,
    should_exit: bool,
}

impl NativeApp {
    fn new(proxy: EventLoopProxy<AppEvent>, hub: Arc<StateHub>) -> Self {
        let _ = skins::ensure_user_skins_dir();
        let manifest: Manifest =
            serde_json::from_str(embedded_manifest_json()).expect("valid embedded manifest.json");
        let mut poses = HashMap::new();
        for l in &manifest.layers {
            poses.insert(l.id.clone(), LayerPose::default());
        }

        let prefs = load_prefs();
        let external_skins = skins::discover_skins("skin://");
        let sfx_mode = SfxMode::parse(&prefs.sfx_mode);
        let sfx = SfxEngine::new(sfx_mode, prefs.sfx_volume);
        let rig = RigController::new(manifest);

        let mut ui_state = UiState::default();
        ui_state.lang = if prefs.lang.eq_ignore_ascii_case("ko") { "ko".to_string() } else { "en".to_string() };
        ui_state.current_cam = prefs.camera_preset.clone();
        ui_state.sfx_mode = sfx_mode;
        ui_state.sfx_volume = prefs.sfx_volume;
        ui_state.target_fps = if prefs.target_fps <= 30 { 30 } else { 60 };
        ui_state.backdrop = prefs.backdrop.clone();
        ui_state.suit_smooth = prefs.suit_smooth;
        ui_state.suit_pattern = prefs.suit_pattern;
        ui_state.current_variant = skins::read_active_skin()
            .filter(|id| external_skins.iter().any(|s| &s.id == id))
            .unwrap_or_else(|| prefs.active_variant.clone());

        let egui_ctx = egui::Context::default();
        configure_egui_style_and_fonts(&egui_ctx);

        let now = Instant::now();
        Self {
            proxy,
            hub,
            window: None,
            hwnd: None,
            renderer: None,
            egui_ctx,
            egui_winit: None,
            egui_renderer: None,
            rig,
            poses,
            sfx,
            ui_state,
            prefs,
            external_skins,
            tray: None,
            #[cfg(windows)]
            vdm_probe: VirtualDesktopProbe::new(),
            last_frame: now,
            last_draw: now - Duration::from_secs(1),
            last_interaction: now,
            last_cursor_poll: now,
            last_desktop_poll: now,
            desktop_visible: true,
            fps_frames: 0,
            fps_accum: 0.0,
            last_bridge_seq: 0,
            last_click_through: None,
            bubble_test_return: None,
            modifiers: Modifiers::default(),
            cursor_phys: (0.0, 0.0),
            pointer_down: false,
            drag_mode: None,
            down_phys: (0.0, 0.0),
            last_phys: (0.0, 0.0),
            down_hit: None,
            pet_accum_dist: 0.0,
            pet_accum_dx: 0.0,
            pet_accum_dy: 0.0,
            should_exit: false,
        }
    }

    fn bump_activity(&mut self) {
        self.last_interaction = Instant::now();
    }

    fn state_accent(&self, key: &str) -> egui::Color32 {
        self.rig
            .manifest
            .states
            .get(key)
            .map(|s| rgb_f32_to_color32(s.eye_color))
            .unwrap_or(egui::Color32::from_rgb(44, 230, 255))
    }

    fn apply_state(&mut self, key: &str, detail: &str, bubble: &str, force: bool, bubbles: &[String]) {
        if !self.rig.manifest.states.contains_key(key) {
            return;
        }
        self.bump_activity();
        self.rig.set_state(key, force);
        self.ui_state.status_detail = detail.to_string();
        let col = self.state_accent(key);

        let list: Vec<String> = if !bubbles.is_empty() {
            bubbles.to_vec()
        } else if !bubble.trim().is_empty() {
            vec![bubble.trim().to_string()]
        } else if key == "waiting" {
            if self.ui_state.lang == "ko" {
                vec!["이대로 진행할까요? 확인을 기다리고 있어요!".to_string()]
            } else {
                vec!["Ready to proceed? Waiting for your confirmation!".to_string()]
            }
        } else {
            Vec::new()
        };

        if !list.is_empty() {
            if key == "waiting" {
                self.ui_state.bubbles.push_single(&list[0], col, false, true, 8.2);
            } else {
                self.ui_state.bubbles.push_sequence(&list, col, key == "working");
            }
        } else if matches!(key, "idle" | "drowsy" | "sleeping") {
            self.ui_state.bubbles.clear_status();
        }
    }

    fn apply_bridge_snapshot(&mut self, snap: WidgetStateSnapshot) {
        if snap.seq > 0 && snap.seq == self.last_bridge_seq {
            return;
        }
        if snap.seq > 0 {
            self.last_bridge_seq = snap.seq;
        }
        self.bubble_test_return = None;
        self.rig.sync_server_work_time(snap.work_sec as f32);
        if !snap.state.is_empty() {
            self.apply_state(&snap.state, &snap.detail, &snap.bubble, false, &snap.bubbles);
        }
        if let Some(cam) = snap.camera.as_deref() {
            self.apply_camera(cam, false, true);
        }
    }

    fn apply_camera(&mut self, preset: &str, immediate: bool, clear_custom: bool) {
        if !self.rig.manifest.camera_presets.contains_key(preset) {
            return;
        }
        self.bump_activity();
        self.ui_state.current_cam = preset.to_string();
        self.prefs.camera_preset = preset.to_string();
        if clear_custom {
            self.prefs.custom_camera = None;
        }
        if let Some(r) = self.renderer.as_mut() {
            r.set_camera_preset(preset, immediate);
        }
        save_prefs(&self.prefs);
    }

    fn apply_variant(&mut self, variant_id: &str, persist: bool, force: bool) {
        self.bump_activity();
        let ok = if let Some(r) = self.renderer.as_mut() {
            r.apply_variant(variant_id, &self.external_skins, force)
        } else {
            false
        };
        if !ok {
            if variant_id != "standard" {
                let msg = if self.ui_state.lang == "ko" {
                    "선택한 스킨 에셋을 불러올 수 없습니다."
                } else {
                    "Could not load the selected skin assets."
                };
                self.ui_state.bubbles.push_single(
                    msg,
                    egui::Color32::from_rgb(250, 180, 50),
                    true,
                    false,
                    3.2,
                );
            }
            return;
        }
        self.ui_state.current_variant = variant_id.to_string();
        if persist {
            self.prefs.active_variant = variant_id.to_string();
            save_prefs(&self.prefs);
            skins::write_active_skin(variant_id);
        }
    }

    fn sync_external_skins(&mut self, activate: Option<String>) {
        self.external_skins = skins::discover_skins("skin://");
        // Sync tray submenu items
        if let Some(ref mut tray) = self.tray {
            let found_ids: HashSet<String> = self
                .external_skins
                .iter()
                .map(|s| format!("var:{}", s.id))
                .collect();
            let stale: Vec<String> = tray
                .variant_items
                .keys()
                .filter(|k| !found_ids.contains(*k))
                .cloned()
                .collect();
            for key in stale {
                if let Some(item) = tray.variant_items.remove(&key) {
                    let _ = tray.variant_submenu.remove(&item);
                }
            }
            for skin in &self.external_skins {
                let mid = format!("var:{}", skin.id);
                if !tray.variant_items.contains_key(&mid) {
                    let item = MenuItem::with_id(&mid, &skin.label, true, None);
                    let _ = tray.variant_submenu.insert(&item, 1);
                    tray.variant_items.insert(mid, item);
                }
            }
        }

        let current = self.ui_state.current_variant.clone();
        if let Some(act) = activate {
            if act == "standard" || self.external_skins.iter().any(|s| s.id == act) {
                self.apply_variant(&act, true, false);
                return;
            }
        }
        if current != "standard" && !self.external_skins.iter().any(|s| s.id == current) {
            self.apply_variant("standard", true, false);
        } else if current != "standard" {
            self.apply_variant(&current, false, false);
        }
    }

    fn set_move_unlocked(&mut self, on: bool) {
        self.ui_state.move_unlocked = on;
        if let Some(ref tray) = self.tray {
            tray.move_item.set_checked(on);
        }
        if on {
            self.set_click_through_cached(false);
        }
    }

    fn set_click_through_cached(&mut self, ignore: bool) {
        if self.last_click_through == Some(ignore) {
            return;
        }
        self.last_click_through = Some(ignore);
        #[cfg(windows)]
        if let Some(hwnd) = self.hwnd {
            set_window_click_through(hwnd, ignore);
        }
    }

    fn edge_resize_direction(&self, phys_x: f32, phys_y: f32) -> Option<(usize, CursorIcon)> {
        if !self.ui_state.move_unlocked {
            return None;
        }
        let r = self.renderer.as_ref()?;
        let w = r.viewport_w as f32;
        let h = r.viewport_h as f32;
        let edge = 10.0;
        let left = phys_x <= edge;
        let right = phys_x >= w - edge;
        let top = phys_y <= edge;
        let bottom = phys_y >= h - edge;
        match (left, right, top, bottom) {
            (true, _, true, _) => Some((4, CursorIcon::NwResize)),
            (_, true, true, _) => Some((5, CursorIcon::NeResize)),
            (true, _, _, true) => Some((7, CursorIcon::SwResize)),
            (_, true, _, true) => Some((8, CursorIcon::SeResize)),
            (true, _, _, _) => Some((1, CursorIcon::WResize)),
            (_, true, _, _) => Some((2, CursorIcon::EResize)),
            (_, _, true, _) => Some((3, CursorIcon::NResize)),
            (_, _, _, true) => Some((6, CursorIcon::SResize)),
            _ => None,
        }
    }

    fn is_over_ui_at_phys(&self, phys_x: f32, phys_y: f32) -> bool {
        let scale = self.window.as_ref().map(|w| w.scale_factor() as f32).unwrap_or(1.0);
        let lp = egui::Pos2::new(phys_x / scale, phys_y / scale);
        self.ui_state.interactive_rects.iter().any(|r| r.contains(lp))
    }

    fn is_interactive_at_phys(&self, phys_x: f32, phys_y: f32) -> bool {
        if self.ui_state.move_unlocked || self.pointer_down || self.ui_state.backdrop != "transparent" {
            return true;
        }
        if self.is_over_ui_at_phys(phys_x, phys_y) {
            return true;
        }
        if let Some(r) = self.renderer.as_ref() {
            return r.is_opaque_at(phys_x, phys_y, &self.poses, 22);
        }
        false
    }

    fn is_character_at_phys(&self, phys_x: f32, phys_y: f32) -> bool {
        if self.is_over_ui_at_phys(phys_x, phys_y) {
            return false;
        }
        if self.ui_state.move_unlocked || self.ui_state.backdrop != "transparent" {
            return true;
        }
        self.renderer
            .as_ref()
            .map(|r| r.is_opaque_at(phys_x, phys_y, &self.poses, 22))
            .unwrap_or(false)
    }

    fn handle_ui_action(&mut self, act: UiAction) {
        match act {
            UiAction::SetLang(l) => {
                let norm = if l.eq_ignore_ascii_case("ko") { "ko" } else { "en" };
                self.ui_state.lang = norm.to_string();
                self.prefs.lang = norm.to_string();
                save_prefs(&self.prefs);
            }
            UiAction::SetState(st, force) => self.apply_state(&st, "", "", force, &[]),
            UiAction::TriggerBlink => {
                self.bump_activity();
                self.rig.trigger_blink();
            }
            UiAction::SetVariant(v) => self.apply_variant(&v, true, false),
            UiAction::ReloadSkins => {
                self.sync_external_skins(None);
                let n = self.external_skins.len();
                let msg = if self.ui_state.lang == "ko" {
                    format!("스킨 {n}개 감지됨")
                } else {
                    format!("{n} skin(s) detected")
                };
                self.ui_state.bubbles.push_single(
                    &msg,
                    egui::Color32::from_rgb(56, 210, 255),
                    true,
                    false,
                    2.6,
                );
            }
            UiAction::OpenSkinsFolder => open_skins_folder(),
            UiAction::SetCamera(c) => self.apply_camera(&c, false, true),
            UiAction::ResetView => {
                let c = self.ui_state.current_cam.clone();
                self.apply_camera(&c, false, true);
            }
            UiAction::TogglePanView => self.ui_state.pan_view_mode = !self.ui_state.pan_view_mode,
            UiAction::ToggleMoveUnlocked => self.set_move_unlocked(!self.ui_state.move_unlocked),
            UiAction::SetSfxMode(m) => {
                self.sfx.set_mode(m);
                self.ui_state.sfx_mode = m;
                self.prefs.sfx_mode = m.as_str().to_string();
                save_prefs(&self.prefs);
            }
            UiAction::SetSfxVolume(v) => {
                self.sfx.set_volume(v);
                self.ui_state.sfx_volume = v;
                self.prefs.sfx_volume = v;
                save_prefs(&self.prefs);
            }
            UiAction::SetBackdrop(b) => {
                self.ui_state.backdrop = b.clone();
                self.prefs.backdrop = b.clone();
                if let Some(r) = self.renderer.as_mut() {
                    r.backdrop = b;
                }
                if self.ui_state.backdrop != "transparent" {
                    self.set_click_through_cached(false);
                }
                save_prefs(&self.prefs);
            }
            UiAction::SetFpsCap(fps) => {
                let cap = if fps <= 30 { 30 } else { 60 };
                self.ui_state.target_fps = cap;
                self.prefs.target_fps = cap;
                save_prefs(&self.prefs);
            }
            UiAction::TestBubble => {
                let prev = if self.rig.state_name == "responding" {
                    "idle".to_string()
                } else {
                    self.rig.state_name.clone()
                };
                self.ui_state.bubbles.clear_dedup();
                let msgs = if self.ui_state.lang == "ko" {
                    vec![
                        "안녕하세요! 메카-샤크 데스크톱 컴패니언입니다.".to_string(),
                        "클릭하거나 쓰다듬어 보시고, H 키로 설정을 열어보세요!".to_string(),
                    ]
                } else {
                    vec![
                        "Hi! I'm Mecha-Shark, your interactive desktop companion.".to_string(),
                        "Try poking or petting me, or press H to open controls!".to_string(),
                    ]
                };
                self.apply_state("responding", "intro", "", true, &msgs);
                self.bubble_test_return = Some((Instant::now() + Duration::from_millis(6800), prev));
            }
            UiAction::ToggleHeat(tier) => {
                if self.rig.overheat_tier == tier {
                    self.rig.simulate_work_time(0.0);
                } else {
                    self.rig.simulate_work_time(if tier == 1 { 620.0 } else { 1860.0 });
                    if matches!(self.rig.state_name.as_str(), "error" | "drowsy" | "sleeping") {
                        self.apply_state("working", "", "", false, &[]);
                    }
                }
            }
            UiAction::AutoResetOverrides => {
                self.rig.overrides = Default::default();
                self.ui_state.suit_smooth = 0.78;
                self.ui_state.suit_pattern = 0.65;
                if let Some(r) = self.renderer.as_mut() {
                    r.suit_smooth = 0.78;
                    r.suit_pattern = 0.65;
                }
                self.prefs.suit_smooth = 0.78;
                self.prefs.suit_pattern = 0.65;
                save_prefs(&self.prefs);
            }
            UiAction::SetSuitFinish(sm, pt) => {
                self.ui_state.suit_smooth = sm;
                self.ui_state.suit_pattern = pt;
                if let Some(r) = self.renderer.as_mut() {
                    r.suit_smooth = sm;
                    r.suit_pattern = pt;
                }
                self.prefs.suit_smooth = sm;
                self.prefs.suit_pattern = pt;
                save_prefs(&self.prefs);
            }
            UiAction::StartWindowDrag => {
                if let Some(ref w) = self.window {
                    let _ = w.drag_window();
                }
            }
            UiAction::StartResizeSe => {
                #[cfg(windows)]
                if let Some(hwnd) = self.hwnd {
                    start_native_resize(hwnd, 8);
                }
            }
            UiAction::QuitApp => {
                append_app_log("lifecycle.log", "QUIT requested via native HUD/Tray");
                self.should_exit = true;
            }
        }
    }

    fn handle_tray_menu(&mut self, id: &str) {
        if let Some(var_id) = id.strip_prefix("var:") {
            self.apply_variant(var_id, true, false);
            return;
        }
        match id {
            "skins_reload" => self.handle_ui_action(UiAction::ReloadSkins),
            "skins_open" => open_skins_folder(),
            "cam_full" => self.apply_camera("full", false, true),
            "cam_upper" => self.apply_camera("upper", false, true),
            "cam_face" => self.apply_camera("face", false, true),
            "sfx_mute" => self.handle_ui_action(UiAction::SetSfxMode(SfxMode::Mute)),
            "sfx_alerts" => self.handle_ui_action(UiAction::SetSfxMode(SfxMode::Alerts)),
            "sfx_all" => self.handle_ui_action(UiAction::SetSfxMode(SfxMode::All)),
            "fps_30" => self.handle_ui_action(UiAction::SetFpsCap(30)),
            "fps_60" => self.handle_ui_action(UiAction::SetFpsCap(60)),
            "lang_en" => self.handle_ui_action(UiAction::SetLang("en".to_string())),
            "lang_ko" => self.handle_ui_action(UiAction::SetLang("ko".to_string())),
            "toggle_hud" => {
                self.bump_activity();
                self.ui_state.hud_open = !self.ui_state.hud_open;
            }
            "toggle_move" => self.set_move_unlocked(!self.ui_state.move_unlocked),
            "toggle_all_desktops" => {
                let next = !self.prefs.all_desktops;
                self.prefs.all_desktops = next;
                save_prefs(&self.prefs);
                if let Some(ref tray) = self.tray {
                    tray.all_desktops_item.set_checked(next);
                }
                #[cfg(windows)]
                if let Some(hwnd) = self.hwnd {
                    set_window_all_desktops(hwnd, next);
                }
                if next {
                    self.desktop_visible = true;
                }
                let ko = self.ui_state.lang == "ko";
                let msg = match (ko, next) {
                    (true, true) => "모든 가상 데스크톱에 표시하도록 설정했습니다.",
                    (true, false) => "현재 가상 데스크톱에만 표시하도록 설정했습니다.",
                    (false, true) => "Now visible on all virtual desktops.",
                    (false, false) => "Confined to the current virtual desktop.",
                };
                self.ui_state.bubbles.push_single(msg, egui::Color32::from_rgb(56, 210, 255), true, false, 4.0);
            }
            "reset_pos" => {
                self.prefs.window_size = None;
                save_prefs(&self.prefs);
                if let Some(ref w) = self.window {
                    let _ = w.request_inner_size(LogicalSize::new(420.0, 540.0));
                    position_bottom_right(w);
                }
            }
            "toggle_autostart" => {
                let next = !is_autostart_enabled();
                let ko = self.ui_state.lang == "ko";
                let msg = match set_autostart_enabled(next) {
                    Ok(_) => match (ko, next) {
                        (true, true) => "Windows 시작 시 자동 실행을 켰습니다.".to_string(),
                        (true, false) => "Windows 시작 시 자동 실행을 껐습니다.".to_string(),
                        (false, true) => "Enabled Start with Windows.".to_string(),
                        (false, false) => "Disabled Start with Windows.".to_string(),
                    },
                    Err(e) => if ko {
                        format!("자동 실행 설정 실패: {e}")
                    } else {
                        format!("Autostart update failed: {e}")
                    },
                };
                if let Some(ref tray) = self.tray {
                    tray.autostart_item.set_checked(is_autostart_enabled());
                }
                self.ui_state.bubbles.push_single(&msg, egui::Color32::from_rgb(56, 210, 255), true, false, 4.0);
            }
            "toggle_hook" => {
                let ko = self.ui_state.lang == "ko";
                let res = if hook::is_global_hook_installed() {
                    hook::uninstall_global_hook()
                } else {
                    hook::install_global_hook()
                };
                let msg = match res {
                    Ok(m) => m,
                    Err(e) => if ko {
                        format!("훅 설정 실패: {e}")
                    } else {
                        format!("Hook setup failed: {e}")
                    },
                };
                if let Some(ref tray) = self.tray {
                    tray.hook_item.set_checked(hook::is_global_hook_installed());
                }
                self.ui_state.bubbles.push_single(&msg, egui::Color32::from_rgb(56, 210, 255), true, false, 4.0);
            }
            "quit" => self.handle_ui_action(UiAction::QuitApp),
            _ => {}
        }
    }

    fn compute_effective_fps(&self, now: Instant) -> u32 {
        let cap = self.ui_state.target_fps;
        let cam_settling = self.renderer.as_ref().map(|r| r.is_camera_settling()).unwrap_or(false);
        let active_state = !matches!(self.rig.state_name.as_str(), "idle" | "drowsy" | "sleeping");
        let recent = now.duration_since(self.last_interaction) < Duration::from_millis(2500);
        if self.ui_state.hud_open
            || self.pointer_down
            || self.ui_state.bubbles.has_visible()
            || active_state
            || cam_settling
            || recent
        {
            return cap;
        }
        match self.rig.state_name.as_str() {
            "sleeping" => cap.min(15),
            "drowsy" => cap.min(24),
            _ => cap.min(30),
        }
    }

    fn poll_global_cursor_and_desktop(&mut self, now: Instant) {
        let Some(ref win) = self.window else { return };
        let minimized = win.is_minimized().unwrap_or(false);

        #[cfg(windows)]
        if !self.prefs.all_desktops && now.duration_since(self.last_desktop_poll) >= Duration::from_millis(400) {
            self.last_desktop_poll = now;
            if let Some(hwnd) = self.hwnd {
                self.desktop_visible = !minimized && self.vdm_probe.is_on_current_desktop(hwnd);
            }
        } else if self.prefs.all_desktops {
            self.desktop_visible = !minimized;
        }

        if !self.desktop_visible {
            return;
        }

        let poll_interval = match self.rig.state_name.as_str() {
            "sleeping" => Duration::from_millis(90),
            "drowsy" => Duration::from_millis(50),
            _ => Duration::from_millis(16),
        };
        if now.duration_since(self.last_cursor_poll) < poll_interval {
            return;
        }
        self.last_cursor_poll = now;

        #[cfg(windows)]
        if let Some((gx, gy)) = get_global_cursor_pos() {
            if let Ok(pos) = win.inner_position() {
                let sz = win.inner_size();
                if sz.width > 0 && sz.height > 0 {
                    let rx = (gx - pos.x) as f32;
                    let ry = (gy - pos.y) as f32;
                    let wf = sz.width as f32;
                    let hf = sz.height as f32;
                    let scale = win.scale_factor().max(0.5) as f32;
                    let inside = rx >= 0.0 && rx <= wf && ry >= 0.0 && ry <= hf;
                    let dx = rx - wf * 0.5;
                    let dy = ry - hf * 0.35;
                    let dist = dx.hypot(dy);
                    self.rig.set_global_pointer(
                        dx / (wf * 0.5).max(1.0),
                        dy / (hf * 0.5).max(1.0),
                        dist / scale,
                    );
                    let should_ignore = if inside {
                        if self.is_interactive_at_phys(rx, ry) {
                            self.bump_activity();
                            false
                        } else {
                            true
                        }
                    } else {
                        !(self.ui_state.move_unlocked || self.pointer_down)
                    };
                    self.set_click_through_cached(should_ignore);
                }
            }
        }
    }

    fn render_now(&mut self) {
        let now = Instant::now();
        if let Some((ret_at, ref prev)) = self.bubble_test_return {
            if now >= ret_at {
                let target = prev.clone();
                self.bubble_test_return = None;
                if self.rig.state_name == "responding" {
                    self.apply_state(&target, "", "", false, &[]);
                }
            }
        }

        let dt = now.duration_since(self.last_frame).as_secs_f32().max(0.0);
        self.last_frame = now;

        if !self.desktop_visible {
            self.rig.advance_wall_clock(dt);
            return;
        }

        self.last_draw = now;
        self.rig.update(dt, dt, None, &mut self.poses);

        // Drain SFX cues
        for cue in self.rig.pending_sfx.drain(..) {
            self.sfx.play(cue.event, cue.happiness, cue.is_rub);
        }
        if let Some(_next_st) = self.rig.auto_state_changed.take() {
            self.ui_state.status_detail.clear();
        }

        // Run egui frame
        let (Some(win), Some(egui_winit), Some(egui_renderer), Some(renderer)) = (
            self.window.as_ref(),
            self.egui_winit.as_mut(),
            self.egui_renderer.as_mut(),
            self.renderer.as_mut(),
        ) else {
            return;
        };

        renderer.update_hierarchy_and_camera(dt, &self.poses);

        let raw_input = egui_winit.take_egui_input(win);
        let mut ui_actions = Vec::new();
        let full_output = self.egui_ctx.run_ui(raw_input, |ctx| {
            ui_actions = build_overlay_ui(ctx, &mut self.ui_state, &mut self.rig, &self.external_skins);
        });
        egui_winit.handle_platform_output(win, full_output.platform_output);
        let tris = self.egui_ctx.tessellate(full_output.shapes, full_output.pixels_per_point);
        let screen_desc = egui_wgpu::ScreenDescriptor {
            size_in_pixels: [renderer.viewport_w.max(1), renderer.viewport_h.max(1)],
            pixels_per_point: full_output.pixels_per_point,
        };

        for (id, deltas) in &full_output.textures_delta.set {
            for delta in deltas {
                egui_renderer.update_texture(&renderer.device, &renderer.queue, *id, delta);
            }
        }

        let needs_reconfig = renderer.render_frame(&self.poses, &self.rig.vfx, |dev, q, enc, view| {
            let extra = egui_renderer.update_buffers(dev, q, enc, &tris, &screen_desc);
            if !extra.is_empty() {
                q.submit(extra);
            }
            let rpass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("egui_overlay_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            let mut rpass_static = rpass.forget_lifetime();
            egui_renderer.render(&mut rpass_static, &tris, &screen_desc);
        });

        for id in &full_output.textures_delta.free {
            egui_renderer.free_texture(id);
        }

        if needs_reconfig {
            let sz = win.inner_size();
            renderer.resize(sz.width, sz.height);
        }

        for act in ui_actions {
            self.handle_ui_action(act);
        }

        self.fps_frames += 1;
        self.fps_accum += dt;
        if self.fps_accum >= 0.4 {
            self.ui_state.fps_display = (self.fps_frames as f32 / self.fps_accum).round() as u32;
            self.fps_frames = 0;
            self.fps_accum = 0.0;
        }
    }
}

impl ApplicationHandler<AppEvent> for NativeApp {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let (init_w, init_h) = self
            .prefs
            .window_size
            .map(|[w, h]| (w.clamp(180, 1600) as f64, h.clamp(220, 1800) as f64))
            .unwrap_or((420.0, 540.0));

        let attrs = Window::default_attributes()
            .with_title("Mecha-Shark Companion")
            .with_inner_size(LogicalSize::new(init_w, init_h))
            .with_min_inner_size(LogicalSize::new(180.0, 220.0))
            .with_transparent(true)
            .with_decorations(false)
            .with_resizable(true)
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_skip_taskbar(true)
            .with_no_redirection_bitmap(true);

        let window = Arc::new(event_loop.create_window(attrs).expect("create overlay window"));
        position_bottom_right(&window);

        #[cfg(windows)]
        {
            self.hwnd = hwnd_from_window(&window);
            if let Some(hwnd) = self.hwnd {
                set_window_all_desktops(hwnd, self.prefs.all_desktops);
            }
        }

        let mut renderer = WgpuRenderer::new(window.clone(), self.rig.manifest.clone())
            .expect("init pure-Rust wgpu renderer");
        renderer.suit_smooth = self.prefs.suit_smooth;
        renderer.suit_pattern = self.prefs.suit_pattern;
        renderer.backdrop = self.prefs.backdrop.clone();
        if let Some([cx, cy, z]) = self.prefs.custom_camera {
            renderer.set_camera_view(cx, cy, z, true);
        } else {
            renderer.set_camera_preset(&self.prefs.camera_preset, true);
        }
        let active_var = self.ui_state.current_variant.clone();
        if active_var != "standard" {
            let _ = renderer.apply_variant(&active_var, &self.external_skins, false);
        }

        let egui_winit = egui_winit::State::new(
            self.egui_ctx.clone(),
            egui::ViewportId::ROOT,
            &window,
            Some(window.scale_factor() as f32),
            None,
            Some(renderer.device.limits().max_texture_dimension_2d as usize),
        );
        let egui_renderer = egui_wgpu::Renderer::new(
            &renderer.device,
            renderer.surface_format,
            egui_wgpu::RendererOptions {
                msaa_samples: 1,
                depth_stencil_format: None,
                dithering: false,
                predictable_texture_filtering: false,
            },
        );

        self.tray = build_tray(&self.prefs, &self.external_skins);
        self.renderer = Some(renderer);
        self.egui_winit = Some(egui_winit);
        self.egui_renderer = Some(egui_renderer);
        self.window = Some(window);

        // Start click-through on transparent backdrop until cursor hits character or HUD
        if self.ui_state.backdrop == "transparent" && !self.ui_state.move_unlocked {
            self.set_click_through_cached(true);
        }

        // Apply initial hub state snapshot
        let snap = self.hub.snapshot();
        self.apply_bridge_snapshot(snap);
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: AppEvent) {
        match event {
            AppEvent::BridgeState(snap) => self.apply_bridge_snapshot(snap),
            AppEvent::SkinsChanged(act) => self.sync_external_skins(act),
            AppEvent::TrayMenu(id) => self.handle_tray_menu(&id),
            AppEvent::TrayLeftClick => {
                if let Some(ref w) = self.window {
                    w.set_minimized(false);
                    w.set_window_level(WindowLevel::AlwaysOnTop);
                    w.focus_window();
                }
            }
        }
        if self.should_exit {
            event_loop.exit();
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        if let (Some(win), Some(ew)) = (self.window.as_ref(), self.egui_winit.as_mut()) {
            let resp = ew.on_window_event(win, &event);
            if resp.consumed {
                self.bump_activity();
                return;
            }
        }

        match event {
            WindowEvent::CloseRequested => {
                // Prevent accidental Alt+F4 closing; quit via HUD Quit App or Tray Quit
            }
            WindowEvent::Resized(size) => {
                if let Some(r) = self.renderer.as_mut() {
                    r.resize(size.width, size.height);
                }
                if let Some(ref w) = self.window {
                    let scale = w.scale_factor().max(0.5);
                    let lw = (size.width as f64 / scale).round() as u32;
                    let lh = (size.height as f64 / scale).round() as u32;
                    if lw >= 180 && lh >= 220 {
                        self.prefs.window_size = Some([lw, lh]);
                        save_prefs(&self.prefs);
                    }
                }
            }
            WindowEvent::ModifiersChanged(m) => {
                self.modifiers = m;
            }
            WindowEvent::Focused(false) => {
                self.pointer_down = false;
                self.drag_mode = None;
                self.down_hit = None;
            }
            WindowEvent::CursorLeft { .. } => {
                self.rig.pointer_active = false;
            }
            WindowEvent::CursorMoved { position, .. } => {
                let px = position.x as f32;
                let py = position.y as f32;
                self.cursor_phys = (px, py);

                if !self.pointer_down && !self.is_interactive_at_phys(px, py) {
                    self.set_click_through_cached(true);
                    return;
                }

                if let Some(ref w) = self.window {
                    if let Some((_, icon)) = self.edge_resize_direction(px, py) {
                        w.set_cursor(icon);
                    } else if !self.pointer_down {
                        let hovered = self
                            .renderer
                            .as_ref()
                            .and_then(|r| r.hit_test_point(px, py, &self.poses))
                            .is_some();
                        w.set_cursor(if hovered { CursorIcon::Pointer } else { CursorIcon::Default });
                        if hovered {
                            self.bump_activity();
                        }
                    }
                }

                if !self.pointer_down {
                    return;
                }
                self.bump_activity();

                let scale = self.window.as_ref().map(|w| w.scale_factor() as f32).unwrap_or(1.0);
                let dx_px = (px - self.last_phys.0) / scale;
                let dy_px = (py - self.last_phys.1) / scale;
                let total_move = ((px - self.down_phys.0) / scale).hypot((py - self.down_phys.1) / scale);

                if self.drag_mode == Some(DragMode::Poke) && total_move > 7.0 {
                    if let Some(ref hit) = self.down_hit {
                        self.drag_mode = Some(if hit.zone == "head" || hit.zone == "dorsal_fin" {
                            DragMode::Pet
                        } else {
                            DragMode::Rub
                        });
                    } else {
                        self.drag_mode = Some(DragMode::Pan);
                    }
                }

                match self.drag_mode {
                    Some(DragMode::Pet) => {
                        self.pet_accum_dist += dx_px.hypot(dy_px);
                        self.pet_accum_dx += dx_px;
                        self.pet_accum_dy += dy_px;
                        if self.pet_accum_dist > 12.0 {
                            let live = self
                                .renderer
                                .as_ref()
                                .and_then(|r| r.hit_test_point(px, py, &self.poses))
                                .or_else(|| self.down_hit.clone());
                            if let Some(h) = live {
                                if h.zone == "head" || h.zone == "dorsal_fin" {
                                    self.rig.handle_pet(&h, self.pet_accum_dx, self.pet_accum_dy);
                                } else {
                                    self.rig.handle_rub(&h, self.pet_accum_dx, self.pet_accum_dy);
                                }
                            }
                            self.pet_accum_dist = 0.0;
                            self.pet_accum_dx = 0.0;
                            self.pet_accum_dy = 0.0;
                        }
                    }
                    Some(DragMode::Rub) => {
                        if dx_px.hypot(dy_px) >= 2.0 {
                            if let Some(h) = self.renderer.as_ref().and_then(|r| r.hit_test_point(px, py, &self.poses)) {
                                self.rig.handle_rub(&h, dx_px, dy_px);
                            }
                        }
                    }
                    Some(DragMode::Pan) => {
                        if let Some(r) = self.renderer.as_mut() {
                            let dnx = (px - self.last_phys.0) / (r.viewport_w.max(1) as f32);
                            let dny = (py - self.last_phys.1) / (r.viewport_h.max(1) as f32);
                            r.pan_camera(dnx * 0.9, dny * 0.9);
                            self.prefs.custom_camera = Some([r.camera_target.center_x, r.camera_target.center_y, r.camera_target.zoom]);
                            save_prefs(&self.prefs);
                        }
                    }
                    _ => {}
                }
                self.last_phys = (px, py);
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let (px, py) = self.cursor_phys;
                if state == ElementState::Pressed {
                    if !self.is_character_at_phys(px, py) {
                        if !self.is_interactive_at_phys(px, py) {
                            self.set_click_through_cached(true);
                        }
                        return;
                    }
                    self.bump_activity();
                    let ctrl = self.modifiers.state().control_key();
                    let shift = self.modifiers.state().shift_key();
                    let alt = self.modifiers.state().alt_key();

                    if button == MouseButton::Right
                        || button == MouseButton::Middle
                        || (button == MouseButton::Left && (ctrl || self.ui_state.pan_view_mode))
                    {
                        self.pointer_down = true;
                        self.down_phys = (px, py);
                        self.last_phys = (px, py);
                        self.down_hit = None;
                        self.drag_mode = Some(DragMode::Pan);
                        return;
                    }
                    if button != MouseButton::Left {
                        return;
                    }
                    if let Some((wmsz, _)) = self.edge_resize_direction(px, py) {
                        #[cfg(windows)]
                        if let Some(hwnd) = self.hwnd {
                            start_native_resize(hwnd, wmsz);
                        }
                        return;
                    }
                    if self.ui_state.move_unlocked || shift || alt {
                        if let Some(ref w) = self.window {
                            let _ = w.drag_window();
                        }
                        return;
                    }

                    self.pointer_down = true;
                    self.down_phys = (px, py);
                    self.last_phys = (px, py);
                    self.pet_accum_dist = 0.0;
                    self.pet_accum_dx = 0.0;
                    self.pet_accum_dy = 0.0;
                    self.down_hit = self.renderer.as_ref().and_then(|r| r.hit_test_point(px, py, &self.poses));
                    self.drag_mode = Some(if self.down_hit.is_some() { DragMode::Poke } else { DragMode::Pan });
                } else {
                    if self.pointer_down && self.drag_mode == Some(DragMode::Poke) {
                        if let Some(ref hit) = self.down_hit {
                            let scale = self.window.as_ref().map(|w| w.scale_factor() as f32).unwrap_or(1.0);
                            let dx = (px - self.down_phys.0) / scale;
                            let dy = (py - self.down_phys.1) / scale;
                            if dx.hypot(dy) <= 7.0 {
                                self.rig.handle_poke(hit, dx, dy);
                            }
                        }
                    }
                    self.pointer_down = false;
                    self.drag_mode = None;
                    self.down_hit = None;
                }
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (px, py) = self.cursor_phys;
                if !self.is_character_at_phys(px, py) {
                    if !self.is_interactive_at_phys(px, py) {
                        self.set_click_through_cached(true);
                    }
                    return;
                }
                self.bump_activity();
                let dy = match delta {
                    MouseScrollDelta::LineDelta(_, y) => y,
                    MouseScrollDelta::PixelDelta(p) => p.y as f32,
                };
                if let Some(r) = self.renderer.as_mut() {
                    r.zoom_camera(if dy > 0.0 { 1.12 } else { 0.89 });
                    self.prefs.custom_camera = Some([r.camera_target.center_x, r.camera_target.center_y, r.camera_target.zoom]);
                    save_prefs(&self.prefs);
                }
            }
            WindowEvent::KeyboardInput { event, .. } => {
                if event.state != ElementState::Pressed {
                    return;
                }
                self.bump_activity();
                match event.logical_key {
                    Key::Named(NamedKey::Escape) => {
                        if self.ui_state.move_unlocked {
                            self.set_move_unlocked(false);
                        }
                        self.ui_state.pan_view_mode = false;
                    }
                    Key::Character(ref s) => {
                        let c = s.as_str();
                        if c.eq_ignore_ascii_case("h") {
                            self.ui_state.hud_open = !self.ui_state.hud_open;
                        } else if let Some(idx) = c.parse::<usize>().ok().filter(|&n| (1..=9).contains(&n)) {
                            const KEYS: [&str; 9] = [
                                "idle", "drowsy", "sleeping", "thinking", "working", "waiting",
                                "responding", "done", "error",
                            ];
                            self.apply_state(KEYS[idx - 1], "", "", false, &[]);
                        }
                    }
                    _ => {}
                }
            }
            WindowEvent::RedrawRequested => {
                self.render_now();
            }
            _ => {}
        }

        if self.should_exit {
            event_loop.exit();
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if self.should_exit {
            event_loop.exit();
            return;
        }
        let now = Instant::now();
        self.poll_global_cursor_and_desktop(now);

        if !self.desktop_visible {
            let dt = now.duration_since(self.last_frame).as_secs_f32().max(0.0);
            self.last_frame = now;
            self.rig.advance_wall_clock(dt);
            event_loop.set_control_flow(ControlFlow::WaitUntil(now + Duration::from_millis(350)));
            return;
        }

        let eff_fps = self.compute_effective_fps(now).max(1);
        let frame_dur = Duration::from_secs_f32(1.0 / (eff_fps as f32));
        let next_due = self.last_draw + frame_dur;
        if now >= next_due {
            if let Some(ref w) = self.window {
                w.request_redraw();
            }
            event_loop.set_control_flow(ControlFlow::WaitUntil(now + frame_dur));
        } else {
            event_loop.set_control_flow(ControlFlow::WaitUntil(next_due));
        }
    }
}

pub fn run_native_app() {
    platform::install_panic_logger();
    let Some(_instance_guard) = platform::SingleInstanceGuard::acquire() else {
        append_app_log("lifecycle.log", "DUPLICATE INSTANCE blocked by single-instance mutex");
        return;
    };
    append_app_log("lifecycle.log", "START Mecha-Shark Companion (Native wgpu)");

    let event_loop = EventLoop::<AppEvent>::with_user_event()
        .build()
        .expect("create winit EventLoop");
    let proxy = event_loop.create_proxy();

    // Forward tray menu & icon clicks into winit EventLoopProxy
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(Arc::new(move |ev: MenuEvent| {
        let _ = menu_proxy.send_event(AppEvent::TrayMenu(ev.id.0));
    })));
    let tray_proxy = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |ev: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: TrayMouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = ev
        {
            let _ = tray_proxy.send_event(AppEvent::TrayLeftClick);
        }
    }));

    // Start embedded HTTP/SSE bridge (127.0.0.1:8765), transcript watcher & scoped UIA watcher on Tokio
    let hub = StateHub::new();
    let emit_proxy = proxy.clone();
    hub.set_emitter(move |snap| {
        let _ = emit_proxy.send_event(AppEvent::BridgeState(snap.clone()));
    });
    let reload_proxy = proxy.clone();
    hub.set_skins_reload_handler(move |activate| {
        let _ = reload_proxy.send_event(AppEvent::SkinsChanged(activate));
    });

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    hub.attach_runtime(rt.handle().clone());
    rt.spawn({
        let h = Arc::clone(&hub);
        async move {
            spawn_http_bridge(Arc::clone(&h), 8765);
            spawn_transcript_watcher(Arc::clone(&h));
            uia_watcher::spawn_uia_stream_watcher(h);
        }
    });

    // OS-native skin folder watcher (0% idle CPU)
    let skins_proxy = proxy.clone();
    spawn_skins_watcher(move |act| {
        let _ = skins_proxy.send_event(AppEvent::SkinsChanged(act));
    });

    let mut app = NativeApp::new(proxy, hub);
    let _ = event_loop.run_app(&mut app);
    append_app_log("lifecycle.log", "EXIT Mecha-Shark Companion (Native wgpu)");
    drop(rt);
}
