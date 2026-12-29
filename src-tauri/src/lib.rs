mod ambient_rim;
mod audio_reactive;
mod bridge;
mod fullscreen;
pub mod hook;
mod input_forward;
mod skins;
mod uia_watcher;
mod updater;

use bridge::{
    spawn_http_bridge, spawn_transcript_watcher, StateHub, WidgetStateSnapshot, STATE_DROWSY,
    STATE_SLEEPING,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use skins::ExternalSkin;
use std::sync::{
    atomic::{AtomicBool, AtomicIsize, Ordering},
    Arc, Condvar, Mutex, OnceLock,
};
use std::time::Duration;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Size, State, WebviewWindow,
};

/// Race-free Condvar wake signal for dormant background workers (`ambient_rim`, `audio_reactive`).
/// Producers always store their `AtomicBool` with `Release` BEFORE calling `notify()`,
/// and consumers always evaluate `is_dormant()` AFTER acquiring `lock` inside `wait_while_dormant()`.
pub struct WakeSignal {
    lock: Mutex<u64>,
    cvar: Condvar,
}

impl WakeSignal {
    pub fn new() -> Self {
        Self {
            lock: Mutex::new(0),
            cvar: Condvar::new(),
        }
    }

    pub fn notify(&self) {
        let mut g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        *g = g.wrapping_add(1);
        self.cvar.notify_all();
    }

    /// Block with 0% CPU while `is_dormant()` returns `true` (immune to lost & spurious wakeups).
    pub fn wait_while_dormant<F>(&self, mut is_dormant: F)
    where
        F: FnMut() -> bool,
    {
        let mut g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        while is_dormant() {
            g = self.cvar.wait(g).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Sleep up to `dur` unless interrupted early by `notify()`.
    pub fn sleep_interruptible(&self, dur: Duration) {
        let g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let start_gen = *g;
        let _ = self
            .cvar
            .wait_timeout_while(g, dur, |gen| *gen == start_gen);
    }
}

#[derive(Clone, Serialize)]
struct GlobalCursorPayload {
    #[serde(rename = "clientX")]
    client_x: f64,
    #[serde(rename = "clientY")]
    client_y: f64,
    #[serde(rename = "dxNorm")]
    dx_norm: f64,
    #[serde(rename = "dyNorm")]
    dy_norm: f64,
    #[serde(rename = "distPx")]
    dist_px: f64,
    #[serde(rename = "insideWindow")]
    inside_window: bool,
}

#[derive(Clone, Serialize)]
struct SkinsStatePayload {
    skins: Vec<ExternalSkin>,
    active: Option<String>,
}

#[derive(Clone, Serialize)]
struct SkinsUpdatedPayload {
    skins: Vec<ExternalSkin>,
    activate: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
struct PersistedSettings {
    #[serde(rename = "allDesktops")]
    all_desktops: bool,
    lang: String,
    #[serde(rename = "ambientRim")]
    ambient_rim: bool,
    #[serde(rename = "audioReactive")]
    audio_reactive: bool,
    character: String,
    #[serde(rename = "autoHideFullscreen")]
    auto_hide_fullscreen: bool,
    #[serde(rename = "retreatStyle")]
    retreat_style: String,
    #[serde(rename = "retreatStyleAuto")]
    retreat_style_auto: Option<String>,
    #[serde(rename = "retreatStyleManual")]
    retreat_style_manual: Option<String>,
    #[serde(rename = "retreatPeekAmount")]
    retreat_peek_amount: f32,
    #[serde(rename = "retreatPeekAlerts")]
    retreat_peek_alerts: bool,
    #[serde(rename = "retreatHotkey")]
    retreat_hotkey: bool,
    #[serde(rename = "lastUpdateCheckEpoch")]
    last_update_check_epoch: u64,
    #[serde(rename = "cachedLatestTag")]
    cached_latest_tag: Option<String>,
    #[serde(rename = "cachedReleaseUrl")]
    cached_release_url: Option<String>,
}

impl Default for PersistedSettings {
    fn default() -> Self {
        Self {
            all_desktops: false,
            lang: "en".to_string(),
            ambient_rim: true,
            audio_reactive: false,
            character: "mecha_shark".to_string(),
            auto_hide_fullscreen: true,
            retreat_style: "hide".to_string(),
            retreat_style_auto: Some("hide".to_string()),
            retreat_style_manual: Some("hide".to_string()),
            retreat_peek_amount: 0.35,
            retreat_peek_alerts: true,
            retreat_hotkey: false,
            last_update_check_epoch: 0,
            cached_latest_tag: None,
            cached_release_url: None,
        }
    }
}

fn normalize_retreat_style(raw: &str) -> String {
    if raw.eq_ignore_ascii_case("peek") {
        "peek".to_string()
    } else {
        "hide".to_string()
    }
}

#[derive(Clone, Serialize)]
struct FrontendSettingsPayload {
    lang: String,
    character: String,
    #[serde(rename = "allDesktops")]
    all_desktops: bool,
    #[serde(rename = "ambientRim")]
    ambient_rim: bool,
    #[serde(rename = "audioReactive")]
    audio_reactive: bool,
    #[serde(rename = "autoHideFullscreen")]
    auto_hide_fullscreen: bool,
    #[serde(rename = "retreatStyle")]
    retreat_style: String,
    #[serde(rename = "retreatStyleAuto")]
    retreat_style_auto: String,
    #[serde(rename = "retreatStyleManual")]
    retreat_style_manual: String,
    #[serde(rename = "retreatPeekAmount")]
    retreat_peek_amount: f32,
    #[serde(rename = "retreatPeekAlerts")]
    retreat_peek_alerts: bool,
    #[serde(rename = "retreatHotkey")]
    retreat_hotkey: bool,
    #[serde(rename = "ambientRimRgba")]
    ambient_rim_rgba: ambient_rim::AmbientRimPayload,
}

#[derive(Clone, Serialize)]
struct SystemTogglesPayload {
    #[serde(rename = "allDesktops")]
    all_desktops: bool,
    autostart: bool,
    #[serde(rename = "agyHook")]
    agy_hook: bool,
    #[serde(rename = "codexHook")]
    codex_hook: bool,
    #[serde(rename = "autoHideFullscreen")]
    auto_hide_fullscreen: bool,
    #[serde(rename = "retreatStyle")]
    retreat_style: String,
    #[serde(rename = "retreatStyleAuto")]
    retreat_style_auto: String,
    #[serde(rename = "retreatStyleManual")]
    retreat_style_manual: String,
    #[serde(rename = "retreatPeekAmount")]
    retreat_peek_amount: f32,
    #[serde(rename = "retreatPeekAlerts")]
    retreat_peek_alerts: bool,
    #[serde(rename = "retreatHotkey")]
    retreat_hotkey: bool,
}

#[derive(Clone, Serialize)]
struct ToggleActionResult {
    ok: bool,
    enabled: bool,
    error: Option<String>,
}

struct AppState {
    hub: Arc<StateHub>,
    settings: Mutex<PersistedSettings>,
    move_unlocked: Arc<AtomicBool>,
    all_desktops: Arc<AtomicBool>,
    ambient_rim_enabled: Arc<AtomicBool>,
    ambient_rim_rgba: Arc<Mutex<[f32; 4]>>,
    audio_reactive_enabled: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    retreat_dormant: Arc<AtomicBool>,
    workers_active: Arc<AtomicBool>,
    rim_wake: Arc<WakeSignal>,
    audio_wake: Arc<WakeSignal>,
    allow_exit: Arc<AtomicBool>,
    last_skins_fp: Arc<Mutex<String>>,
    latest_update: Arc<Mutex<Option<updater::UpdateCheckResult>>>,
    move_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    hide_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    retreat_saved_pos: Mutex<Option<(i32, i32)>>,
    retreat_docked_edge: Mutex<Option<String>>,
    fullscreen_ctrl: Arc<fullscreen::FullscreenController>,
}

fn sync_workers_active(
    window_visible: &AtomicBool,
    retreat_dormant: &AtomicBool,
    workers_active: &AtomicBool,
    rim_wake: &WakeSignal,
    audio_wake: &WakeSignal,
) {
    let active =
        window_visible.load(Ordering::Acquire) && !retreat_dormant.load(Ordering::Acquire);
    let prev = workers_active.swap(active, Ordering::AcqRel);
    if prev != active {
        rim_wake.notify();
        audio_wake.notify();
    }
}

#[cfg(windows)]
struct SingleInstanceGuard {
    handle: windows::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl SingleInstanceGuard {
    fn acquire() -> Option<Self> {
        use windows::core::w;
        use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
        use windows::Win32::System::Threading::CreateMutexW;

        let handle = unsafe {
            CreateMutexW(
                None,
                false,
                w!("Local\\AgentCompanion_SingleInstance_v1"),
            )
        }
        .ok()?;
        let already = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        if already {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return None;
        }
        Some(Self { handle })
    }
}

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        use windows::Win32::Foundation::CloseHandle;
        unsafe {
            let _ = CloseHandle(self.handle);
        }
    }
}

#[cfg(not(windows))]
struct SingleInstanceGuard;

#[cfg(not(windows))]
impl SingleInstanceGuard {
    fn acquire() -> Option<Self> {
        Some(Self)
    }
}

fn app_data_dir() -> Option<std::path::PathBuf> {
    skins::user_skins_dir().and_then(|d| d.parent().map(|p| p.to_path_buf()))
}

fn sanitize_char_id(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if !trimmed.is_empty()
        && trimmed.len() <= 48
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        trimmed
    } else {
        "mecha_shark".to_string()
    }
}

fn load_persisted_settings() -> PersistedSettings {
    let Some(dir) = app_data_dir() else {
        return PersistedSettings::default();
    };
    let json_path = dir.join("settings.json");
    if let Ok(raw) = std::fs::read_to_string(&json_path) {
        if let Ok(mut parsed) = serde_json::from_str::<PersistedSettings>(&raw) {
            parsed.lang = if parsed.lang.eq_ignore_ascii_case("ko") {
                "ko".to_string()
            } else {
                "en".to_string()
            };
            parsed.character = sanitize_char_id(&parsed.character);
            parsed.retreat_style = normalize_retreat_style(&parsed.retreat_style);
            let auto_style = parsed
                .retreat_style_auto
                .as_deref()
                .map(normalize_retreat_style)
                .unwrap_or_else(|| parsed.retreat_style.clone());
            let manual_style = parsed
                .retreat_style_manual
                .as_deref()
                .map(normalize_retreat_style)
                .unwrap_or_else(|| parsed.retreat_style.clone());
            parsed.retreat_style_auto = Some(auto_style);
            parsed.retreat_style_manual = Some(manual_style);
            parsed.retreat_peek_amount = if parsed.retreat_peek_amount.is_finite() {
                parsed.retreat_peek_amount.clamp(0.15, 0.65)
            } else {
                0.35
            };
            return parsed;
        }
    }
    PersistedSettings::default()
}

fn save_persisted_settings(settings: &PersistedSettings) {
    static WRITE_LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    let _guard = WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = app_data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(body) = serde_json::to_string_pretty(settings) {
            let final_path = dir.join("settings.json");
            let tmp_path = dir.join("settings.json.tmp");
            if std::fs::write(&tmp_path, body + "\n").is_ok() {
                if std::fs::rename(&tmp_path, &final_path).is_err() {
                    let _ = std::fs::copy(&tmp_path, &final_path);
                    let _ = std::fs::remove_file(&tmp_path);
                }
            }
        }
    }
}

fn update_persisted_settings(state: &AppState, f: impl FnOnce(&mut PersistedSettings)) {
    static PENDING_SETTINGS: OnceLock<Mutex<Option<PersistedSettings>>> = OnceLock::new();
    static FLUSH_SCHEDULED: AtomicBool = AtomicBool::new(false);

    let snapshot = if let Ok(mut g) = state.settings.lock() {
        f(&mut g);
        Some(g.clone())
    } else {
        None
    };
    if let Some(s) = snapshot {
        let slot = PENDING_SETTINGS.get_or_init(|| Mutex::new(None));
        if let Ok(mut g) = slot.lock() {
            *g = Some(s);
        }
        // Coalesce rapid slider/toggle writes into a single atomic disk flush after 150ms
        if !FLUSH_SCHEDULED.swap(true, Ordering::AcqRel) {
            tauri::async_runtime::spawn_blocking(move || {
                std::thread::sleep(Duration::from_millis(150));
                FLUSH_SCHEDULED.store(false, Ordering::Release);
                let latest = PENDING_SETTINGS
                    .get_or_init(|| Mutex::new(None))
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take());
                if let Some(to_save) = latest {
                    save_persisted_settings(&to_save);
                }
            });
        }
    }
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> FrontendSettingsPayload {
    let s = state
        .settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let rgba = state
        .ambient_rim_rgba
        .lock()
        .map(|g| *g)
        .unwrap_or([0.48, 0.58, 0.72, 0.24]);
    let retreat_style_auto = s
        .retreat_style_auto
        .as_deref()
        .map(normalize_retreat_style)
        .unwrap_or_else(|| normalize_retreat_style(&s.retreat_style));
    let retreat_style_manual = s
        .retreat_style_manual
        .as_deref()
        .map(normalize_retreat_style)
        .unwrap_or_else(|| normalize_retreat_style(&s.retreat_style));
    FrontendSettingsPayload {
        lang: s.lang,
        character: s.character,
        all_desktops: s.all_desktops,
        ambient_rim: s.ambient_rim,
        audio_reactive: s.audio_reactive,
        auto_hide_fullscreen: s.auto_hide_fullscreen,
        retreat_style: s.retreat_style,
        retreat_style_auto,
        retreat_style_manual,
        retreat_peek_amount: s.retreat_peek_amount,
        retreat_peek_alerts: s.retreat_peek_alerts,
        retreat_hotkey: s.retreat_hotkey && state.fullscreen_ctrl.is_hotkey_registered(),
        ambient_rim_rgba: ambient_rim::AmbientRimPayload {
            r: rgba[0],
            g: rgba[1],
            b: rgba[2],
            strength: rgba[3],
        },
    }
}

#[tauri::command]
async fn get_system_toggles(state: State<'_, AppState>) -> Result<SystemTogglesPayload, String> {
    let all_desktops = state.all_desktops.load(Ordering::Relaxed);
    let (
        auto_hide_fullscreen,
        retreat_style,
        retreat_style_auto,
        retreat_style_manual,
        retreat_peek_amount,
        retreat_peek_alerts,
    ) = state
        .settings
        .lock()
        .map(|g| {
            let legacy = normalize_retreat_style(&g.retreat_style);
            let auto_s = g
                .retreat_style_auto
                .as_deref()
                .map(normalize_retreat_style)
                .unwrap_or_else(|| legacy.clone());
            let manual_s = g
                .retreat_style_manual
                .as_deref()
                .map(normalize_retreat_style)
                .unwrap_or_else(|| legacy.clone());
            (
                g.auto_hide_fullscreen,
                legacy,
                auto_s,
                manual_s,
                g.retreat_peek_amount,
                g.retreat_peek_alerts,
            )
        })
        .unwrap_or((
            true,
            "hide".to_string(),
            "hide".to_string(),
            "hide".to_string(),
            0.35,
            true,
        ));
    let retreat_hotkey = state.fullscreen_ctrl.is_hotkey_registered();
    let (autostart, agy_hook, codex_hook) = tokio::task::spawn_blocking(|| {
        (
            is_autostart_enabled(),
            hook::is_global_hook_installed(),
            hook::is_codex_hook_installed(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(SystemTogglesPayload {
        all_desktops,
        autostart,
        agy_hook,
        codex_hook,
        auto_hide_fullscreen,
        retreat_style,
        retreat_style_auto,
        retreat_style_manual,
        retreat_peek_amount,
        retreat_peek_alerts,
        retreat_hotkey,
    })
}

#[tauri::command]
fn set_auto_hide_fullscreen(state: State<'_, AppState>, enabled: bool) -> bool {
    update_persisted_settings(&state, |s| s.auto_hide_fullscreen = enabled);
    state.fullscreen_ctrl.set_auto_hide_enabled(enabled);
    enabled
}

#[tauri::command]
fn set_retreat_style_auto(state: State<'_, AppState>, style: String) -> String {
    let clean = normalize_retreat_style(&style);
    update_persisted_settings(&state, |s| {
        s.retreat_style_auto = Some(clean.clone());
    });
    clean
}

#[tauri::command]
fn set_retreat_style_manual(state: State<'_, AppState>, style: String) -> String {
    let clean = normalize_retreat_style(&style);
    update_persisted_settings(&state, |s| {
        s.retreat_style = clean.clone();
        s.retreat_style_manual = Some(clean.clone());
    });
    clean
}

#[tauri::command]
fn set_retreat_peek_amount(state: State<'_, AppState>, amount: f32) -> f32 {
    let clamped = if amount.is_finite() {
        amount.clamp(0.15, 0.65)
    } else {
        0.35
    };
    update_persisted_settings(&state, |s| s.retreat_peek_amount = clamped);
    clamped
}

#[tauri::command]
fn set_retreat_peek_alerts(state: State<'_, AppState>, enabled: bool) -> bool {
    update_persisted_settings(&state, |s| s.retreat_peek_alerts = enabled);
    enabled
}

#[tauri::command]
async fn set_retreat_hotkey(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<ToggleActionResult, String> {
    let ctrl = Arc::clone(&state.fullscreen_ctrl);
    let (registered, err) = tokio::task::spawn_blocking(move || ctrl.set_hotkey_enabled(enabled))
        .await
        .map_err(|e| e.to_string())?;
    let ok = registered == enabled;
    update_persisted_settings(&state, |s| s.retreat_hotkey = registered);
    Ok(ToggleActionResult {
        ok,
        enabled: registered,
        error: if ok { None } else { err },
    })
}

#[tauri::command]
fn get_fullscreen_state(state: State<'_, AppState>) -> fullscreen::FullscreenPayload {
    state.fullscreen_ctrl.latest_payload()
}

#[tauri::command]
fn get_retreat_edge(window: WebviewWindow, state: State<'_, AppState>) -> String {
    if let Ok(g) = state.retreat_docked_edge.lock() {
        if let Some(edge) = g.as_ref() {
            return edge.clone();
        }
    }
    if let Some((win_rect, mon_rect, _)) = fullscreen::get_window_and_monitor_rects(&window) {
        return fullscreen::choose_retreat_edge(win_rect, mon_rect).to_string();
    }
    "right".to_string()
}

#[tauri::command]
fn set_retreat_window_state(
    window: WebviewWindow,
    state: State<'_, AppState>,
    stage: String,
    edge: Option<String>,
    dock: bool,
    dormant: bool,
) -> Result<String, String> {
    // Pause background rim-capture & WASAPI audio workers during both Full Hide AND Partial Hide (peek)
    let workers_paused = dormant || stage != "visible";
    state.retreat_dormant.store(workers_paused, Ordering::Release);
    sync_workers_active(
        &state.window_visible,
        &state.retreat_dormant,
        &state.workers_active,
        &state.rim_wake,
        &state.audio_wake,
    );

    if let Ok(g) = state.hide_item.lock() {
        if let Some(item) = g.as_ref() {
            let label = if stage == "visible" {
                "Hide Companion"
            } else {
                "Show Companion"
            };
            let _ = item.set_text(label);
        }
    }

    if dock {
        let mut resolved_edge = edge
            .as_deref()
            .filter(|e| *e == "left" || *e == "right")
            .map(|e| e.to_string());
        if let Some((win_rect, mon_rect, _work_rect)) =
            fullscreen::get_window_and_monitor_rects(&window)
        {
            if let Ok(mut saved) = state.retreat_saved_pos.lock() {
                if saved.is_none() {
                    *saved = Some((win_rect.left, win_rect.top));
                }
            }
            let final_edge = resolved_edge
                .take()
                .or_else(|| state.retreat_docked_edge.lock().ok().and_then(|g| g.clone()))
                .unwrap_or_else(|| fullscreen::choose_retreat_edge(win_rect, mon_rect).to_string());
            if let Ok(mut g) = state.retreat_docked_edge.lock() {
                *g = Some(final_edge.clone());
            }
            // Preserve the user's exact vertical window position across visible / peek / hide / fullscreen
            // (only clamping inside monitor bounds so docking never causes a vertical jump near the taskbar).
            let (dx, dy) =
                fullscreen::compute_docked_position(win_rect, mon_rect, mon_rect, &final_edge);
            if dx != win_rect.left || dy != win_rect.top {
                let _ = fullscreen::set_window_pos_noactivate(&window, dx, dy);
            } else if stage.starts_with("peek") {
                fullscreen::raise_topmost_noactivate(&window);
            }
            return Ok(final_edge);
        }
        return Ok(resolved_edge.unwrap_or_else(|| "right".to_string()));
    }

    // Undocking -> restore saved pre-retreat physical window position without stealing focus
    let saved_pos = state
        .retreat_saved_pos
        .lock()
        .ok()
        .and_then(|mut g| g.take());
    let prev_edge = state
        .retreat_docked_edge
        .lock()
        .ok()
        .and_then(|mut g| g.take())
        .or(edge)
        .unwrap_or_else(|| "right".to_string());
    if let Some((sx, sy)) = saved_pos {
        let already_at_pos = fullscreen::get_window_and_monitor_rects(&window)
            .map(|(wr, _, _)| wr.left == sx && wr.top == sy)
            .unwrap_or(false);
        if !already_at_pos {
            let _ = fullscreen::set_window_pos_noactivate_keep_zorder(&window, sx, sy);
        }
    }
    Ok(prev_edge)
}

#[tauri::command]
fn set_all_desktops(window: WebviewWindow, state: State<'_, AppState>, enabled: bool) -> bool {
    let prev = state.all_desktops.swap(enabled, Ordering::Relaxed);
    if prev != enabled {
        update_persisted_settings(&state, |s| s.all_desktops = enabled);
    }
    apply_all_desktops_setting(&window, enabled);
    if enabled {
        state.window_visible.store(true, Ordering::Release);
        sync_workers_active(
            &state.window_visible,
            &state.retreat_dormant,
            &state.workers_active,
            &state.rim_wake,
            &state.audio_wake,
        );
        let _ = window.emit("window:visibility", json!({ "visible": true }));
    }
    enabled
}

#[tauri::command]
async fn set_autostart(enabled: bool) -> ToggleActionResult {
    tokio::task::spawn_blocking(move || match set_autostart_enabled(enabled) {
        Ok(_) => ToggleActionResult {
            ok: true,
            enabled: is_autostart_enabled(),
            error: None,
        },
        Err(e) => ToggleActionResult {
            ok: false,
            enabled: is_autostart_enabled(),
            error: Some(e),
        },
    })
    .await
    .unwrap_or_else(|e| ToggleActionResult {
        ok: false,
        enabled: false,
        error: Some(e.to_string()),
    })
}

#[tauri::command]
async fn set_agy_hook(enabled: bool) -> ToggleActionResult {
    tokio::task::spawn_blocking(move || {
        let res = if enabled {
            hook::install_global_hook()
        } else {
            hook::uninstall_global_hook()
        };
        match res {
            Ok(_) => ToggleActionResult {
                ok: true,
                enabled: hook::is_global_hook_installed(),
                error: None,
            },
            Err(e) => ToggleActionResult {
                ok: false,
                enabled: hook::is_global_hook_installed(),
                error: Some(e),
            },
        }
    })
    .await
    .unwrap_or_else(|e| ToggleActionResult {
        ok: false,
        enabled: false,
        error: Some(e.to_string()),
    })
}

#[tauri::command]
async fn set_codex_hook(enabled: bool) -> ToggleActionResult {
    tokio::task::spawn_blocking(move || {
        let res = if enabled {
            hook::install_codex_hook()
        } else {
            hook::uninstall_codex_hook()
        };
        match res {
            Ok(_) => ToggleActionResult {
                ok: true,
                enabled: hook::is_codex_hook_installed(),
                error: None,
            },
            Err(e) => ToggleActionResult {
                ok: false,
                enabled: hook::is_codex_hook_installed(),
                error: Some(e),
            },
        }
    })
    .await
    .unwrap_or_else(|e| ToggleActionResult {
        ok: false,
        enabled: false,
        error: Some(e.to_string()),
    })
}

#[tauri::command]
fn set_ambient_rim(state: State<'_, AppState>, enabled: bool) -> ambient_rim::AmbientRimPayload {
    let prev = state.ambient_rim_enabled.swap(enabled, Ordering::AcqRel);
    if prev != enabled {
        state.rim_wake.notify();
        update_persisted_settings(&state, |s| s.ambient_rim = enabled);
    }
    let rgba = state
        .ambient_rim_rgba
        .lock()
        .map(|g| *g)
        .unwrap_or([0.48, 0.58, 0.72, 0.24]);
    ambient_rim::AmbientRimPayload {
        r: rgba[0],
        g: rgba[1],
        b: rgba[2],
        strength: rgba[3],
    }
}

#[tauri::command]
fn set_audio_reactive(state: State<'_, AppState>, enabled: bool) -> bool {
    let prev = state.audio_reactive_enabled.swap(enabled, Ordering::AcqRel);
    if prev != enabled {
        state.audio_wake.notify();
        update_persisted_settings(&state, |s| s.audio_reactive = enabled);
    }
    enabled
}

#[tauri::command]
fn set_active_character(state: State<'_, AppState>, char_id: String) {
    let clean = sanitize_char_id(&char_id);
    update_persisted_settings(&state, |s| s.character = clean);
}

#[tauri::command]
fn set_language(state: State<'_, AppState>, lang: String) {
    let is_ko = lang.eq_ignore_ascii_case("ko");
    update_persisted_settings(&state, |s| {
        s.lang = if is_ko { "ko".to_string() } else { "en".to_string() };
    });
}

fn apply_all_desktops_setting(win: &WebviewWindow, enabled: bool) {
    let _ = win.set_visible_on_all_workspaces(enabled);
}

fn append_app_log(filename: &str, line: &str) {
    let Some(skins_dir) = skins::user_skins_dir() else {
        return;
    };
    let Some(app_dir) = skins_dir.parent() else {
        return;
    };
    let _ = std::fs::create_dir_all(app_dir);
    let log_path = app_dir.join(filename);
    // Keep diagnostic log compact (rotate to `<stem>.prev.<ext>` if > 64 KB so last crash context is preserved)
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 65_536 {
            let prev_name = if let Some(stem) = filename.strip_suffix(".log") {
                format!("{stem}.prev.log")
            } else {
                format!("{filename}.prev")
            };
            let prev_path = app_dir.join(prev_name);
            let _ = std::fs::remove_file(&prev_path);
            if std::fs::rename(&log_path, &prev_path).is_err() {
                let _ = std::fs::remove_file(&log_path);
            }
        }
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        use std::io::Write;
        let _ = writeln!(f, "[{ts}] [pid={}] {line}", std::process::id());
    }
}

fn install_panic_logger() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let tname = thread.name().unwrap_or("<unnamed>");
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        let entry = format!("PANIC on thread '{tname}' at {loc}: {msg}");
        append_app_log("crash.log", &entry);
        append_app_log("lifecycle.log", &entry);
        default_hook(info);
    }));
}

#[tauri::command]
fn set_click_through(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn forward_back_to_next_window(window: WebviewWindow, source: Option<String>) -> bool {
    fullscreen::forward_back_to_next_window(&window, source.as_deref().unwrap_or("key"))
}

#[tauri::command]
fn forward_key_to_next_window(
    window: WebviewWindow,
    code: String,
    key: String,
    alt: bool,
    ctrl: bool,
    meta: bool,
) -> bool {
    fullscreen::forward_key_to_next_window(&window, &code, &key, alt, ctrl, meta)
}

#[cfg(windows)]
static MAIN_ORIG_WNDPROC: AtomicIsize = AtomicIsize::new(0);
#[cfg(windows)]
static MAIN_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(windows)]
unsafe extern "system" fn main_hwnd_wndproc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::LRESULT;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, DefWindowProcW, WM_APPCOMMAND, WM_XBUTTONUP, WNDPROC,
    };

    const APPCOMMAND_BROWSER_BACKWARD: u16 = 1;
    const FAPPCOMMAND_MASK: u16 = 0xF000;
    const FAPPCOMMAND_MOUSE: u16 = 0x8000;
    const XBUTTON1_ID: u16 = 1;

    if msg == WM_APPCOMMAND {
        let hi = (((lparam.0 as usize) >> 16) & 0xFFFF) as u16;
        let cmd = hi & !FAPPCOMMAND_MASK;
        if cmd == APPCOMMAND_BROWSER_BACKWARD {
            let source = if (hi & FAPPCOMMAND_MASK) == FAPPCOMMAND_MOUSE {
                "mouse"
            } else {
                "key"
            };
            if let Some(app) = MAIN_APP_HANDLE.get() {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.emit("window:nav-back", json!({ "source": source }));
                }
            }
            return LRESULT(1);
        }
    } else if msg == WM_XBUTTONUP {
        let xbtn = ((wparam.0 >> 16) & 0xFFFF) as u16;
        if xbtn == XBUTTON1_ID {
            if let Some(app) = MAIN_APP_HANDLE.get() {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.emit("window:nav-back", json!({ "source": "mouse" }));
                }
            }
            return LRESULT(1);
        }
    }

    let orig = MAIN_ORIG_WNDPROC.load(Ordering::Acquire);
    if orig != 0 {
        let orig_fn: WNDPROC = Some(std::mem::transmute(orig));
        CallWindowProcW(orig_fn, hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }
}

#[cfg(windows)]
fn install_main_back_wndproc(app: &AppHandle, win: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowLongPtrW, GWLP_WNDPROC};

    let _ = MAIN_APP_HANDLE.set(app.clone());
    if MAIN_ORIG_WNDPROC.load(Ordering::Acquire) != 0 {
        return;
    }
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
    let prev = unsafe {
        SetWindowLongPtrW(
            hwnd,
            GWLP_WNDPROC,
            main_hwnd_wndproc as *const () as isize,
        )
    };
    if prev != 0 {
        MAIN_ORIG_WNDPROC.store(prev, Ordering::Release);
    }
}

#[cfg(not(windows))]
fn install_main_back_wndproc(_app: &AppHandle, _win: &WebviewWindow) {}

#[tauri::command]
fn start_window_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn start_window_resize(window: WebviewWindow, direction: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
        use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
        use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, SC_SIZE, WM_SYSCOMMAND};

        let wmsz: usize = match direction.as_str() {
            "West" => 1,
            "East" => 2,
            "North" => 3,
            "NorthWest" => 4,
            "NorthEast" => 5,
            "South" => 6,
            "SouthWest" => 7,
            "SouthEast" => 8,
            _ => return Err(format!("Unknown resize direction: {direction}")),
        };
        let raw_hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
        unsafe {
            let _ = ReleaseCapture();
            PostMessageW(
                Some(hwnd),
                WM_SYSCOMMAND,
                WPARAM((SC_SIZE as usize) + wmsz),
                LPARAM(0),
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, direction);
        Ok(())
    }
}

#[tauri::command]
fn set_window_size(
    window: WebviewWindow,
    width: f64,
    height: f64,
    reposition: Option<bool>,
) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let (max_w, max_h) = if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let aw = (area.size.width as f64 / scale - 48.0).clamp(240.0, 1600.0);
        let ah = (area.size.height as f64 / scale - 32.0).clamp(280.0, 1800.0);
        (aw, ah)
    } else {
        (1600.0, 1800.0)
    };
    let w = width.clamp(180.0, max_w);
    let h = height.clamp(220.0, max_h);
    window
        .set_size(Size::Logical(LogicalSize::new(w, h)))
        .map_err(|e| e.to_string())?;
    if reposition.unwrap_or(true) {
        let phys_w = (w * scale).round() as i32;
        let phys_h = (h * scale).round() as i32;
        position_bottom_right_for_size(&window, phys_w, phys_h);
    }
    Ok(())
}

#[tauri::command]
fn sync_move_unlocked(state: State<'_, AppState>, unlocked: bool) {
    state.move_unlocked.store(unlocked, Ordering::Relaxed);
    if let Ok(guard) = state.move_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_checked(unlocked);
        }
    }
}

#[tauri::command]
fn get_bridge_state(state: State<'_, AppState>) -> WidgetStateSnapshot {
    state.hub.snapshot()
}

#[tauri::command]
async fn list_external_skins() -> Result<SkinsStatePayload, String> {
    tokio::task::spawn_blocking(|| SkinsStatePayload {
        skins: skins::discover_skins("skin://"),
        active: skins::read_active_skin(),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_skin_layer(skin_id: String, filename: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tokio::task::spawn_blocking(move || {
        let path = skins::resolve_skin_png(&skin_id, &filename)
            .ok_or_else(|| format!("Skin layer not found: {skin_id}/{filename}"))?;
        std::fs::read(&path).map_err(|e| format!("Failed to read skin layer: {e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn set_active_skin(state: State<'_, AppState>, skin_id: String) -> Result<(), String> {
    let fp_lock = Arc::clone(&state.last_skins_fp);
    tokio::task::spawn_blocking(move || {
        skins::write_active_skin(&skin_id);
        // Sync watcher fingerprint immediately so switching skins in HUD doesn't trigger a redundant 1.5s reload
        let fp = skins::skins_fingerprint();
        if let Ok(mut guard) = fp_lock.lock() {
            *guard = fp;
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, AppState>) {
    state.allow_exit.store(true, Ordering::SeqCst);
    state.fullscreen_ctrl.shutdown();
    append_app_log("lifecycle.log", "QUIT requested via HUD button");
    app.exit(0);
}

fn record_and_broadcast_update(app: &AppHandle, res: &updater::UpdateCheckResult, notify_toast: bool) {
    let st = app.state::<AppState>();
    if res.status != "error" {
        if let Ok(mut g) = st.latest_update.lock() {
            *g = Some(res.clone());
        }
        let now_epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let latest_tag = res.latest_version.clone();
        let rel_url = res.release_url.clone();
        update_persisted_settings(&st, |s| {
            s.last_update_check_epoch = now_epoch;
            s.cached_latest_tag = latest_tag;
            s.cached_release_url = Some(rel_url);
        });
    }
    if res.status == "available" {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit(
                "agy:update",
                json!({
                    "status": res.status,
                    "currentVersion": res.current_version,
                    "latestVersion": res.latest_version,
                    "releaseUrl": res.release_url,
                    "notifyToast": notify_toast
                }),
            );
        }
    }
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> updater::UpdateCheckResult {
    let res = tokio::task::spawn_blocking(updater::check_latest_release)
        .await
        .unwrap_or_else(|_| updater::UpdateCheckResult {
            status: "error".to_string(),
            current_version: updater::current_app_version(),
            latest_version: None,
            release_url: updater::RELEASES_LATEST_URL.to_string(),
        });
    record_and_broadcast_update(&app, &res, true);
    res
}

#[tauri::command]
fn get_update_status(state: State<'_, AppState>) -> updater::UpdateCheckResult {
    if let Ok(g) = state.latest_update.lock() {
        if let Some(cached) = g.as_ref() {
            return cached.clone();
        }
    }
    updater::UpdateCheckResult {
        status: "unknown".to_string(),
        current_version: updater::current_app_version(),
        latest_version: None,
        release_url: updater::RELEASES_LATEST_URL.to_string(),
    }
}

#[tauri::command]
fn open_release_page(url: Option<String>) -> Result<(), String> {
    updater::open_release_url(url.as_deref())
}

#[tauri::command]
fn log_frontend_event(kind: String, detail: String) {
    let k: String = kind.chars().take(40).collect();
    let d: String = detail.chars().take(240).collect();
    tauri::async_runtime::spawn_blocking(move || {
        append_app_log("lifecycle.log", &format!("FRONTEND [{k}] {d}"));
    });
}

#[tauri::command]
fn open_skins_folder() -> Result<String, String> {
    let dir = skins::ensure_user_skins_dir()?;
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer.exe").arg(&dir).spawn();
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn reload_skins(app: AppHandle, activate: Option<String>) -> Result<Vec<ExternalSkin>, String> {
    tokio::task::spawn_blocking(move || refresh_external_skins(&app, activate))
        .await
        .map_err(|e| e.to_string())
}

fn apply_discovered_skins(app: &AppHandle, found: Vec<ExternalSkin>, activate: Option<String>) -> Vec<ExternalSkin> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit(
            "skins:updated",
            SkinsUpdatedPayload {
                skins: found.clone(),
                activate,
            },
        );
    }
    found
}

fn refresh_external_skins(app: &AppHandle, activate: Option<String>) -> Vec<ExternalSkin> {
    let (found, _active, fp) = skins::discover_skins_with_fingerprint("skin://");
    if let Ok(mut guard) = app.state::<AppState>().last_skins_fp.lock() {
        *guard = fp;
    }
    apply_discovered_skins(app, found, activate)
}

fn spawn_skins_watcher(app: AppHandle, last_skins_fp: Arc<Mutex<String>>) {
    skins::spawn_skins_watcher(last_skins_fp, move |found, active| {
        let _ = apply_discovered_skins(&app, found, active);
    });
}

fn position_bottom_right_for_size(window: &WebviewWindow, phys_w: i32, phys_h: i32) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
        let margin_x: i32 = (24.0 * scale).round() as i32;
        let margin_y: i32 = (16.0 * scale).round() as i32;
        let max_x = area.position.x + (area.size.width as i32) - phys_w - margin_x;
        let max_y = area.position.y + (area.size.height as i32) - phys_h - margin_y;
        let _ = window.set_position(PhysicalPosition::new(
            max_x.max(area.position.x),
            max_y.max(area.position.y),
        ));
    }
}

fn position_bottom_right(window: &WebviewWindow) {
    if let Ok(win_size) = window.outer_size() {
        position_bottom_right_for_size(window, win_size.width as i32, win_size.height as i32);
    }
}

#[cfg(windows)]
fn get_global_cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) }.is_ok() {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn get_global_cursor_pos() -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
struct RegKeyGuard(windows::Win32::System::Registry::HKEY);

#[cfg(windows)]
impl Drop for RegKeyGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::System::Registry::RegCloseKey(self.0);
        }
    }
}

fn parse_autostart_exe_path(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let inner = rest[..end].trim();
        if inner.is_empty() { None } else { Some(inner) }
    } else {
        trimmed.split_whitespace().next()
    }
}

#[cfg(windows)]
fn is_autostart_enabled() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_EXPAND_SZ, REG_SZ,
        REG_VALUE_TYPE,
    };
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
    };
    if open.is_err() {
        return false;
    }
    let _guard = RegKeyGuard(hkey);
    let mut reg_type = REG_VALUE_TYPE::default();
    let mut byte_len: u32 = 0;
    if unsafe {
        RegQueryValueExW(
            hkey,
            w!("AgentCompanion"),
            None,
            Some(&mut reg_type),
            None,
            Some(&mut byte_len),
        )
    }
    .is_err()
        || byte_len == 0
    {
        return false;
    }
    if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
        return false;
    }
    let mut buf = vec![0u8; byte_len as usize];
    if unsafe {
        RegQueryValueExW(
            hkey,
            w!("AgentCompanion"),
            None,
            Some(&mut reg_type),
            Some(buf.as_mut_ptr()),
            Some(&mut byte_len),
        )
    }
    .is_err()
    {
        return false;
    }
    let words: Vec<u16> = buf[..(byte_len as usize).min(buf.len())]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .take_while(|&w| w != 0)
        .collect();
    let val = String::from_utf16_lossy(&words);
    match parse_autostart_exe_path(&val) {
        Some(exe_path) => {
            if reg_type == REG_EXPAND_SZ && exe_path.contains('%') {
                let expanded = expand_percent_env_vars(exe_path);
                std::path::Path::new(&expanded).is_file()
            } else {
                std::path::Path::new(exe_path).is_file()
            }
        }
        None => false,
    }
}

#[cfg(windows)]
fn expand_percent_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let var_name = &after[..end];
            if !var_name.is_empty() {
                if let Ok(val) = std::env::var(var_name) {
                    out.push_str(&val);
                } else {
                    out.push('%');
                    out.push_str(var_name);
                    out.push('%');
                }
            } else {
                out.push('%');
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(windows)]
fn set_autostart_enabled(enable: bool) -> Result<String, String> {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_SZ,
    };
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
            Some(0),
            KEY_SET_VALUE,
            &mut hkey,
        )
    };
    if open.is_err() {
        return Err(format!("RegOpenKeyExW failed: {:?}", open));
    }
    let _guard = RegKeyGuard(hkey);
    if enable {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let val = format!("\"{}\"", exe.to_string_lossy());
        let wide: Vec<u16> = val.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = unsafe {
            std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2)
        };
        let res = unsafe {
            RegSetValueExW(hkey, w!("AgentCompanion"), Some(0), REG_SZ, Some(bytes))
        };
        if res.is_err() {
            return Err(format!("RegSetValueExW failed: {:?}", res));
        }
        Ok("enabled".to_string())
    } else {
        let _ = unsafe { RegDeleteValueW(hkey, w!("AgentCompanion")) };
        Ok("disabled".to_string())
    }
}

#[cfg(not(windows))]
fn is_autostart_enabled() -> bool {
    false
}

#[cfg(not(windows))]
fn set_autostart_enabled(_enable: bool) -> Result<String, String> {
    Ok("Unsupported on this OS".to_string())
}

#[cfg(windows)]
struct VirtualDesktopProbe {
    vdm: Option<windows::Win32::UI::Shell::IVirtualDesktopManager>,
    com_inited: bool,
    last_recreate: Option<std::time::Instant>,
}

#[cfg(windows)]
impl VirtualDesktopProbe {
    fn create_vdm() -> Option<windows::Win32::UI::Shell::IVirtualDesktopManager> {
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
        unsafe {
            CoCreateInstance::<_, IVirtualDesktopManager>(
                &VirtualDesktopManager,
                None,
                CLSCTX_INPROC_SERVER,
            )
        }
        .ok()
    }

    fn new() -> Self {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

        let com_inited = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let vdm = Self::create_vdm();
        Self {
            vdm,
            com_inited,
            last_recreate: None,
        }
    }

    fn is_on_current_desktop(&mut self, win: &WebviewWindow) -> bool {
        use windows::Win32::Foundation::HWND;
        if self.vdm.is_none() {
            let should_retry = self
                .last_recreate
                .map(|t| t.elapsed() >= Duration::from_secs(3))
                .unwrap_or(true);
            if should_retry {
                self.last_recreate = Some(std::time::Instant::now());
                self.vdm = Self::create_vdm();
            }
        }
        let Some(ref vdm) = self.vdm else {
            return true;
        };
        let Ok(raw_hwnd) = win.hwnd() else {
            return true;
        };
        let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
        match unsafe { vdm.IsWindowOnCurrentVirtualDesktop(hwnd) } {
            Ok(b) => b.as_bool(),
            Err(_) => {
                // Recover from explorer.exe restart (RPC_E_DISCONNECTED) on next backoff tick
                self.vdm = None;
                self.last_recreate = Some(std::time::Instant::now());
                true
            }
        }
    }
}

#[cfg(windows)]
impl Drop for VirtualDesktopProbe {
    fn drop(&mut self) {
        self.vdm = None;
        if self.com_inited {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

fn spawn_global_cursor_poller(
    app: AppHandle,
    hub: Arc<StateHub>,
    all_desktops: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    retreat_dormant: Arc<AtomicBool>,
    workers_active: Arc<AtomicBool>,
    rim_wake: Arc<WakeSignal>,
    audio_wake: Arc<WakeSignal>,
) {
    let _ = std::thread::Builder::new()
        .name("cursor-poller".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            #[cfg(windows)]
            let mut desktop_probe = VirtualDesktopProbe::new();

            let mut cached_win: Option<WebviewWindow> = app.get_webview_window("main");
            let mut last_pt: Option<(i32, i32)> = None;
            let mut last_win_rect: Option<(i32, i32, u32, u32)> = None;
            let mut last_scale: f64 = 0.0;
            let mut last_inside_window = false;
            let mut last_emit_gaze: Option<(f64, f64)> = None;
            let mut idle_ticks: u32 = 0;
            let mut desktop_check_ticks: u32 = 0;
            let mut last_visible_state = true;
            let mut on_current_desktop = true;

            loop {
                let state_code = hub.current_state_code();
                let is_retreated = retreat_dormant.load(Ordering::Acquire);
                let sleep_ms = if !last_visible_state {
                    450
                } else if is_retreated && !last_inside_window {
                    120
                } else if state_code == STATE_SLEEPING && !last_inside_window {
                    200
                } else if state_code == STATE_DROWSY || idle_ticks > 25 {
                    100
                } else {
                    33
                };
                std::thread::sleep(Duration::from_millis(sleep_ms));

                if cached_win.is_none() {
                    cached_win = app.get_webview_window("main");
                }
                let Some(ref win) = cached_win else {
                    continue;
                };

                let win_visible = win.is_visible().unwrap_or(true) && !win.is_minimized().unwrap_or(false);
                desktop_check_ticks = desktop_check_ticks.saturating_add(1);
                if !all_desktops.load(Ordering::Relaxed) {
                    if !last_visible_state || desktop_check_ticks >= 12 {
                        desktop_check_ticks = 0;
                        #[cfg(windows)]
                        {
                            on_current_desktop = desktop_probe.is_on_current_desktop(&win);
                        }
                    }
                } else {
                    on_current_desktop = true;
                }

                let effective_visible = win_visible && on_current_desktop;
                if effective_visible != last_visible_state {
                    last_visible_state = effective_visible;
                    window_visible.store(effective_visible, Ordering::Release);
                    sync_workers_active(
                        &window_visible,
                        &retreat_dormant,
                        &workers_active,
                        &rim_wake,
                        &audio_wake,
                    );
                    let _ = win.emit("window:visibility", json!({ "visible": effective_visible }));
                    if effective_visible {
                        // Force one fresh cursor hit-test on re-appearing
                        last_pt = None;
                    }
                }
                if !effective_visible {
                    continue;
                }

                let Some((gx, gy)) = get_global_cursor_pos() else {
                    continue;
                };
                let moved = last_pt != Some((gx, gy));
                if !moved {
                    idle_ticks = idle_ticks.saturating_add(1);
                    if idle_ticks % 12 != 0 {
                        continue;
                    }
                } else {
                    idle_ticks = 0;
                    last_pt = Some((gx, gy));
                }

                let Ok(pos) = win.inner_position() else { continue };
                let Ok(size) = win.inner_size() else { continue };
                if size.width == 0 || size.height == 0 {
                    continue;
                }
                let rect = (pos.x, pos.y, size.width, size.height);
                let rect_changed = last_win_rect != Some(rect);
                last_win_rect = Some(rect);

                // Skip redundant IPC when neither cursor nor window moved/resized
                if !moved && !rect_changed {
                    continue;
                }
                if rect_changed || last_scale <= 0.0 {
                    last_scale = win.scale_factor().unwrap_or(1.0).max(0.5);
                }
                if rect_changed {
                    rim_wake.notify();
                }
                let scale = last_scale;

                let rel_x_phys = (gx - pos.x) as f64;
                let rel_y_phys = (gy - pos.y) as f64;
                let w_phys = size.width as f64;
                let h_phys = size.height as f64;

                let inside = rel_x_phys >= 0.0
                    && rel_x_phys <= w_phys
                    && rel_y_phys >= 0.0
                    && rel_y_phys <= h_phys;
                let was_inside = last_inside_window;
                last_inside_window = inside;

                // While sleeping or retreated (Full Hide / Partial Hide) with cursor already outside the widget,
                // skip redundant IPC updates (still emit once on inside -> outside exit so click-through re-engages cleanly)
                if (state_code == STATE_SLEEPING || is_retreated) && !inside && !was_inside && !rect_changed {
                    continue;
                }

                let cx_phys = w_phys * 0.5;
                let cy_phys = h_phys * 0.35;
                let dx_px = rel_x_phys - cx_phys;
                let dy_px = rel_y_phys - cy_phys;
                let dist_px = (dx_px * dx_px + dy_px * dy_px).sqrt();
                let dx_norm = dx_px / (w_phys * 0.5).max(1.0);
                let dy_norm = dy_px / (h_phys * 0.5).max(1.0);

                // Distant-cursor gaze deadband: when cursor is outside the widget and didn't just cross
                // the border, skip tiny sub-pixel IPC updates that produce imperceptible eye motion.
                if !inside && !was_inside && !rect_changed {
                    if let Some((prev_dx, prev_dy)) = last_emit_gaze {
                        if (dx_norm - prev_dx).abs() < 0.012 && (dy_norm - prev_dy).abs() < 0.012 {
                            continue;
                        }
                    }
                }
                last_emit_gaze = Some((dx_norm, dy_norm));

                let _ = win.emit(
                    "global-cursor",
                    GlobalCursorPayload {
                        client_x: rel_x_phys / scale,
                        client_y: rel_y_phys / scale,
                        dx_norm,
                        dy_norm,
                        dist_px: dist_px / scale,
                        inside_window: inside,
                    },
                );
            }
        });
}

fn emit_tray_cmd(app: &AppHandle, payload: serde_json::Value) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit("tray:command", payload);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_panic_logger();
    let Some(_instance_guard) = SingleInstanceGuard::acquire() else {
        append_app_log("lifecycle.log", "DUPLICATE INSTANCE blocked by single-instance mutex");
        return;
    };
    append_app_log("lifecycle.log", "START Agent Companion");

    // Right-size the Tokio thread pool (2 async workers, max 4 blocking threads, 512 KB stacks)
    // instead of spawning 16-32 idle threads on high-core CPUs (~10-20 MB RAM savings).
    let _custom_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .thread_stack_size(512 * 1024)
        .enable_all()
        .build()
        .ok();
    if let Some(ref rt) = _custom_rt {
        tauri::async_runtime::set(rt.handle().clone());
    }
    let hub = StateHub::new();
    let init_settings = load_persisted_settings();
    let move_unlocked = Arc::new(AtomicBool::new(false));
    let all_desktops = Arc::new(AtomicBool::new(init_settings.all_desktops));
    let ambient_rim_enabled = Arc::new(AtomicBool::new(init_settings.ambient_rim));
    let ambient_rim_rgba = Arc::new(Mutex::new([0.48f32, 0.58f32, 0.72f32, 0.24f32]));
    let audio_reactive_enabled = Arc::new(AtomicBool::new(init_settings.audio_reactive));
    let window_visible = Arc::new(AtomicBool::new(true));
    let retreat_dormant = Arc::new(AtomicBool::new(false));
    let workers_active = Arc::new(AtomicBool::new(true));
    let rim_wake = Arc::new(WakeSignal::new());
    let audio_wake = Arc::new(WakeSignal::new());
    let fullscreen_ctrl = fullscreen::FullscreenController::new(
        init_settings.auto_hide_fullscreen,
        init_settings.retreat_hotkey,
    );
    let setup_all_desktops = Arc::clone(&all_desktops);
    let poller_all_desktops = Arc::clone(&all_desktops);
    let poller_visible = Arc::clone(&window_visible);
    let poller_dormant = Arc::clone(&retreat_dormant);
    let poller_workers_active = Arc::clone(&workers_active);
    let poller_rim_wake = Arc::clone(&rim_wake);
    let poller_audio_wake = Arc::clone(&audio_wake);
    let rim_hub = Arc::clone(&hub);
    let rim_enabled_worker = Arc::clone(&ambient_rim_enabled);
    let rim_visible_worker = Arc::clone(&workers_active);
    let rim_wake_worker = Arc::clone(&rim_wake);
    let rim_rgba_worker = Arc::clone(&ambient_rim_rgba);
    let audio_enabled_worker = Arc::clone(&audio_reactive_enabled);
    let audio_visible_worker = Arc::clone(&workers_active);
    let audio_wake_worker = Arc::clone(&audio_wake);
    let poller_hub = Arc::clone(&hub);
    let fs_hub = Arc::clone(&hub);
    let fs_ctrl_worker = Arc::clone(&fullscreen_ctrl);
    let allow_exit = Arc::new(AtomicBool::new(false));
    let win_allow_exit = Arc::clone(&allow_exit);
    let run_allow_exit = Arc::clone(&allow_exit);
    let last_skins_fp = Arc::new(Mutex::new(String::new()));
    let watcher_skins_fp = Arc::clone(&last_skins_fp);

    let app = tauri::Builder::default()
        .manage(AppState {
            hub: Arc::clone(&hub),
            settings: Mutex::new(init_settings),
            move_unlocked: Arc::clone(&move_unlocked),
            all_desktops: Arc::clone(&all_desktops),
            ambient_rim_enabled: Arc::clone(&ambient_rim_enabled),
            ambient_rim_rgba: Arc::clone(&ambient_rim_rgba),
            audio_reactive_enabled: Arc::clone(&audio_reactive_enabled),
            window_visible: Arc::clone(&window_visible),
            retreat_dormant: Arc::clone(&retreat_dormant),
            workers_active: Arc::clone(&workers_active),
            rim_wake: Arc::clone(&rim_wake),
            audio_wake: Arc::clone(&audio_wake),
            allow_exit: Arc::clone(&allow_exit),
            last_skins_fp,
            latest_update: Arc::new(Mutex::new(None)),
            move_item: Mutex::new(None),
            hide_item: Mutex::new(None),
            retreat_saved_pos: Mutex::new(None),
            retreat_docked_edge: Mutex::new(None),
            fullscreen_ctrl: Arc::clone(&fullscreen_ctrl),
        })
        .on_window_event(move |window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if !win_allow_exit.load(Ordering::SeqCst) {
                    append_app_log(
                        "lifecycle.log",
                        &format!("WINDOW '{}' CloseRequested (prevented)", window.label()),
                    );
                    api.prevent_close();
                } else {
                    append_app_log(
                        "lifecycle.log",
                        &format!("WINDOW '{}' CloseRequested (allowed)", window.label()),
                    );
                }
            }
            tauri::WindowEvent::Destroyed => {
                append_app_log(
                    "lifecycle.log",
                    &format!("WINDOW '{}' Destroyed", window.label()),
                );
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            forward_back_to_next_window,
            forward_key_to_next_window,
            start_window_drag,
            start_window_resize,
            set_window_size,
            sync_move_unlocked,
            get_bridge_state,
            list_external_skins,
            read_skin_layer,
            set_active_skin,
            set_active_character,
            open_skins_folder,
            reload_skins,
            set_language,
            get_settings,
            get_system_toggles,
            set_all_desktops,
            set_autostart,
            set_agy_hook,
            set_codex_hook,
            set_auto_hide_fullscreen,
            set_retreat_style_auto,
            set_retreat_style_manual,
            set_retreat_peek_amount,
            set_retreat_peek_alerts,
            set_retreat_hotkey,
            get_fullscreen_state,
            get_retreat_edge,
            set_retreat_window_state,
            set_ambient_rim,
            set_audio_reactive,
            check_for_updates,
            get_update_status,
            open_release_page,
            log_frontend_event,
            quit_app
        ])
        .setup(move |app| {
            let app_handle = app.handle().clone();

            // 1. Ensure user skins folder exists & position transparent overlay at bottom-right
            let _ = skins::ensure_user_skins_dir();
            let init_all_desktops = setup_all_desktops.load(Ordering::Relaxed);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
                position_bottom_right(&win);
                let _ = win.set_always_on_top(true);
                apply_all_desktops_setting(&win, init_all_desktops);
                install_main_back_wndproc(&app_handle, &win);
            }

            // 2. Wire StateHub -> Tauri webview push + live skin reload handler + embedded HTTP/SSE bridge
            let emit_handle = app_handle.clone();
            hub.set_emitter(move |snap| {
                if let Some(win) = emit_handle.get_webview_window("main") {
                    let _ = win.emit("agy:state", snap);
                }
            });
            let reload_handle = app_handle.clone();
            hub.set_skins_reload_handler(move |activate| {
                let _ = refresh_external_skins(&reload_handle, activate);
            });
            tauri::async_runtime::spawn({
                let h = Arc::clone(&hub);
                async move {
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        h.attach_runtime(rt);
                    }
                    spawn_http_bridge(Arc::clone(&h), 8765);
                    spawn_transcript_watcher(Arc::clone(&h));
                    uia_watcher::spawn_uia_stream_watcher(h);
                }
            });

            // 3. Build slim rescue-focused System Tray menu (all rich settings live in HUD)
            let toggle_hud =
                MenuItem::with_id(app, "toggle_hud", "Toggle HUD (H)", true, None::<&str>)?;
            let hide_item =
                MenuItem::with_id(app, "toggle_retreat", "Hide Companion", true, None::<&str>)?;
            let move_item = CheckMenuItem::with_id(
                app,
                "toggle_move",
                "Unlock Move & Resize",
                true,
                false,
                None::<&str>,
            )?;
            let reset_pos =
                MenuItem::with_id(app, "reset_pos", "Reset Position & Size", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            if let Ok(mut g) = app.state::<AppState>().move_item.lock() {
                *g = Some(move_item.clone());
            }
            if let Ok(mut g) = app.state::<AppState>().hide_item.lock() {
                *g = Some(hide_item.clone());
            }

            let menu = Menu::with_items(
                app,
                &[&toggle_hud, &hide_item, &move_item, &reset_pos, &sep, &quit],
            )?;

            let tray_icon = Image::new(include_bytes!("../icons/tray_32x32.rgba"), 32, 32);

            TrayIconBuilder::with_id("agent-companion-tray")
                .icon(tray_icon)
                .tooltip("Agent Companion")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_always_on_top(true);
                            let _ = win.set_focus();
                            let st = app.state::<AppState>();
                            st.window_visible.store(true, Ordering::Release);
                            st.retreat_dormant.store(false, Ordering::Release);
                            sync_workers_active(
                                &st.window_visible,
                                &st.retreat_dormant,
                                &st.workers_active,
                                &st.rim_wake,
                                &st.audio_wake,
                            );
                            emit_tray_cmd(app, json!({"type": "retreat_restore"}));
                        }
                    }
                })
                .on_menu_event(|app, event| {
                    match event.id.as_ref() {
                        "toggle_hud" => emit_tray_cmd(app, json!({"type": "toggle_hud"})),
                        "toggle_retreat" => emit_tray_cmd(app, json!({"type": "toggle_retreat"})),
                        "toggle_move" => {
                            let st = app.state::<AppState>();
                            let next = !st.move_unlocked.load(Ordering::Relaxed);
                            st.move_unlocked.store(next, Ordering::Relaxed);
                            if let Ok(g) = st.move_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(next);
                                }
                            }
                            if next {
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.set_ignore_cursor_events(false);
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "move_unlocked", "value": next}));
                        }
                        "reset_pos" => {
                            let st = app.state::<AppState>();
                            if let Ok(mut g) = st.retreat_saved_pos.lock() {
                                *g = None;
                            }
                            if let Ok(mut g) = st.retreat_docked_edge.lock() {
                                *g = None;
                            }
                            st.retreat_dormant.store(false, Ordering::Release);
                            sync_workers_active(
                                &st.window_visible,
                                &st.retreat_dormant,
                                &st.workers_active,
                                &st.rim_wake,
                                &st.audio_wake,
                            );
                            if let Some(win) = app.get_webview_window("main") {
                                let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
                                let _ = win.set_size(Size::Logical(LogicalSize::new(420.0, 540.0)));
                                position_bottom_right_for_size(
                                    &win,
                                    (420.0 * scale).round() as i32,
                                    (540.0 * scale).round() as i32,
                                );
                                emit_tray_cmd(app, json!({"type": "reset_window_size"}));
                            }
                        }
                        "quit" => {
                            let st = app.state::<AppState>();
                            st.allow_exit.store(true, Ordering::SeqCst);
                            st.fullscreen_ctrl.shutdown();
                            append_app_log("lifecycle.log", "QUIT requested via Tray menu");
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .build(app)?;

            // 4. Start adaptive Win32 cursor gaze & virtual-desktop poller + ambient rim sampler + OS-native skins watcher + fullscreen/hotkey worker
            spawn_global_cursor_poller(
                app_handle.clone(),
                poller_hub,
                poller_all_desktops,
                poller_visible,
                poller_dormant,
                poller_workers_active,
                poller_rim_wake,
                poller_audio_wake,
            );
            fullscreen::spawn_fullscreen_and_hotkey_worker(
                app_handle.clone(),
                fs_hub,
                fs_ctrl_worker,
            );
            ambient_rim::spawn_ambient_rim_sampler(
                app_handle.clone(),
                rim_hub,
                rim_enabled_worker,
                rim_visible_worker,
                rim_wake_worker,
                rim_rgba_worker,
            );
            audio_reactive::spawn_audio_reactive_worker(
                app_handle.clone(),
                audio_enabled_worker,
                audio_visible_worker,
                audio_wake_worker,
            );
            spawn_skins_watcher(app_handle.clone(), watcher_skins_fp);

            // 5. Silent non-blocking startup update check with 12-hour cooldown so WinHTTP/Schannel
            // DLLs (~3-6 MB RAM) aren't loaded on every app launch within 12 hours.
            let upd_handle = app_handle;
            tauri::async_runtime::spawn(async move {
                const UPDATE_COOLDOWN_SEC: u64 = 12 * 3600;
                tokio::time::sleep(Duration::from_millis(3500)).await;
                let now_epoch = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let cached = {
                    let st = upd_handle.state::<AppState>();
                    st.settings.lock().ok().map(|s| {
                        (
                            s.last_update_check_epoch,
                            s.cached_latest_tag.clone(),
                            s.cached_release_url.clone(),
                        )
                    })
                };
                if let Some((last_epoch, Some(tag), url)) = cached {
                    if last_epoch > 0 && now_epoch.saturating_sub(last_epoch) < UPDATE_COOLDOWN_SEC {
                        let current = updater::current_app_version();
                        let avail = updater::is_newer_version(&current, &tag);
                        let res = updater::UpdateCheckResult {
                            status: if avail { "available" } else { "up_to_date" }.to_string(),
                            current_version: current,
                            latest_version: Some(tag),
                            release_url: updater::sanitize_release_url(url.as_deref()),
                        };
                        let st = upd_handle.state::<AppState>();
                        if let Ok(mut g) = st.latest_update.lock() {
                            *g = Some(res.clone());
                        }
                        if avail {
                            if let Some(win) = upd_handle.get_webview_window("main") {
                                let _ = win.emit(
                                    "agy:update",
                                    json!({
                                        "status": res.status,
                                        "currentVersion": res.current_version,
                                        "latestVersion": res.latest_version,
                                        "releaseUrl": res.release_url,
                                        "notifyToast": true
                                    }),
                                );
                            }
                        }
                        return;
                    }
                }
                if let Ok(res) = tokio::task::spawn_blocking(updater::check_latest_release).await {
                    if res.status == "available" || res.status == "up_to_date" {
                        record_and_broadcast_update(&upd_handle, &res, res.status == "available");
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Agent Companion");

    app.run(move |_app_handle, event| match event {
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            if !run_allow_exit.load(Ordering::SeqCst) && code.is_none() {
                append_app_log("lifecycle.log", "RUN ExitRequested (code=None, prevented)");
                api.prevent_exit();
            } else {
                append_app_log("lifecycle.log", &format!("RUN ExitRequested (code={code:?})"));
            }
        }
        tauri::RunEvent::Exit => {
            append_app_log("lifecycle.log", "RUN Exit");
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    #[test]
    fn wake_signal_never_misses_wakeup_under_rapid_toggles() {
        let wake = Arc::new(WakeSignal::new());
        let active = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let cycles = Arc::new(AtomicUsize::new(0));

        let w = Arc::clone(&wake);
        let a = Arc::clone(&active);
        let d = Arc::clone(&done);
        let c = Arc::clone(&cycles);
        let worker = std::thread::spawn(move || {
            loop {
                w.wait_while_dormant(|| !a.load(Ordering::Acquire) && !d.load(Ordering::Acquire));
                if d.load(Ordering::Acquire) {
                    break;
                }
                a.store(false, Ordering::Release);
                c.fetch_add(1, Ordering::SeqCst);
            }
        });

        for expected in 1..=60 {
            active.store(true, Ordering::Release);
            wake.notify();
            let deadline = Instant::now() + Duration::from_secs(2);
            while cycles.load(Ordering::SeqCst) < expected {
                assert!(
                    Instant::now() < deadline,
                    "lost wakeup at cycle {expected} (completed={})",
                    cycles.load(Ordering::SeqCst)
                );
                std::thread::yield_now();
            }
        }

        done.store(true, Ordering::Release);
        wake.notify();
        worker.join().expect("worker should exit cleanly");
        assert_eq!(cycles.load(Ordering::SeqCst), 60);
    }

    #[test]
    fn parse_autostart_exe_path_handles_quoted_and_unquoted_values() {
        assert_eq!(
            parse_autostart_exe_path(r#""C:\Program Files\Agent Companion\Agent-Companion.exe""#),
            Some(r"C:\Program Files\Agent Companion\Agent-Companion.exe")
        );
        assert_eq!(
            parse_autostart_exe_path(r#""D:\Apps\Agent-Companion.exe" --minimized"#),
            Some(r"D:\Apps\Agent-Companion.exe")
        );
        assert_eq!(
            parse_autostart_exe_path(r"D:\Apps\Agent-Companion.exe"),
            Some(r"D:\Apps\Agent-Companion.exe")
        );
        assert_eq!(parse_autostart_exe_path("   "), None);
    }

    #[test]
    fn wake_signal_sleep_interruptible_wakes_promptly() {
        let wake = Arc::new(WakeSignal::new());
        let w = Arc::clone(&wake);
        let start = Instant::now();
        let handle = std::thread::spawn(move || {
            w.sleep_interruptible(Duration::from_secs(5));
        });
        std::thread::sleep(Duration::from_millis(30));
        wake.notify();
        handle.join().expect("sleep should wake early");
        assert!(
            start.elapsed() < Duration::from_millis(800),
            "sleep_interruptible did not wake early: {:?}",
            start.elapsed()
        );
    }
}
