mod ambient_rim;
mod audio_reactive;
mod bridge;
pub mod hook;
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
use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::Duration;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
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
}

impl Default for PersistedSettings {
    fn default() -> Self {
        Self {
            all_desktops: false,
            lang: "en".to_string(),
            ambient_rim: true,
            audio_reactive: false,
            character: "mecha_shark".to_string(),
        }
    }
}

#[derive(Clone, Serialize)]
struct FrontendSettingsPayload {
    lang: String,
    character: String,
    #[serde(rename = "ambientRim")]
    ambient_rim: bool,
    #[serde(rename = "audioReactive")]
    audio_reactive: bool,
    #[serde(rename = "ambientRimRgba")]
    ambient_rim_rgba: ambient_rim::AmbientRimPayload,
}

struct AppState {
    hub: Arc<StateHub>,
    settings: Mutex<PersistedSettings>,
    move_unlocked: Arc<AtomicBool>,
    all_desktops: Arc<AtomicBool>,
    lang_ko: Arc<AtomicBool>,
    ambient_rim_enabled: Arc<AtomicBool>,
    ambient_rim_rgba: Arc<Mutex<[f32; 4]>>,
    audio_reactive_enabled: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    rim_wake: Arc<WakeSignal>,
    audio_wake: Arc<WakeSignal>,
    allow_exit: Arc<AtomicBool>,
    last_skins_fp: Arc<Mutex<String>>,
    latest_update: Arc<Mutex<Option<updater::UpdateCheckResult>>>,
    move_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    all_desktops_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    ambient_rim_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    audio_reactive_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    autostart_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    hook_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    codex_hook_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    update_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    variant_submenu: Mutex<Option<Submenu<tauri::Wry>>>,
    variant_menu_items: Mutex<HashMap<String, MenuItem<tauri::Wry>>>,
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
            return parsed;
        }
    }
    PersistedSettings::default()
}

fn save_persisted_settings(settings: &PersistedSettings) {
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
    let snapshot = if let Ok(mut g) = state.settings.lock() {
        f(&mut g);
        Some(g.clone())
    } else {
        None
    };
    if let Some(s) = snapshot {
        save_persisted_settings(&s);
    }
}

fn active_character_of(state: &AppState) -> String {
    state
        .settings
        .lock()
        .map(|g| g.character.clone())
        .unwrap_or_else(|_| "mecha_shark".to_string())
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
    FrontendSettingsPayload {
        lang: s.lang,
        character: s.character,
        ambient_rim: s.ambient_rim,
        audio_reactive: s.audio_reactive,
        ambient_rim_rgba: ambient_rim::AmbientRimPayload {
            r: rgba[0],
            g: rgba[1],
            b: rgba[2],
            strength: rgba[3],
        },
    }
}

#[tauri::command]
fn set_ambient_rim(state: State<'_, AppState>, enabled: bool) -> ambient_rim::AmbientRimPayload {
    let prev = state.ambient_rim_enabled.swap(enabled, Ordering::AcqRel);
    if prev != enabled {
        state.rim_wake.notify();
        update_persisted_settings(&state, |s| s.ambient_rim = enabled);
        if let Ok(g) = state.ambient_rim_item.lock() {
            if let Some(item) = g.as_ref() {
                let _ = item.set_checked(enabled);
            }
        }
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
        if let Ok(g) = state.audio_reactive_item.lock() {
            if let Some(item) = g.as_ref() {
                let _ = item.set_checked(enabled);
            }
        }
    }
    enabled
}

#[tauri::command]
fn get_active_character(state: State<'_, AppState>) -> String {
    active_character_of(&state)
}

#[tauri::command]
fn set_active_character(app: AppHandle, state: State<'_, AppState>, char_id: String) {
    let clean = sanitize_char_id(&char_id);
    update_persisted_settings(&state, |s| s.character = clean);
    sync_tray_variant_submenu(&app, &skins::discover_skins("skin://"));
}

#[tauri::command]
fn set_language(state: State<'_, AppState>, lang: String) {
    let is_ko = lang.eq_ignore_ascii_case("ko");
    state.lang_ko.store(is_ko, Ordering::Relaxed);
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
    // Keep diagnostic log compact (rotate if > 64 KB)
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 65_536 {
            let _ = std::fs::remove_file(&log_path);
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
fn list_external_skins() -> SkinsStatePayload {
    SkinsStatePayload {
        skins: skins::discover_skins("skin://"),
        active: skins::read_active_skin(),
    }
}

#[tauri::command]
fn read_skin_layer(skin_id: String, filename: String) -> Result<tauri::ipc::Response, String> {
    let path = skins::resolve_skin_png(&skin_id, &filename)
        .ok_or_else(|| format!("Skin layer not found: {skin_id}/{filename}"))?;
    let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read skin layer: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn set_active_skin(state: State<'_, AppState>, skin_id: String) {
    skins::write_active_skin(&skin_id);
    // Sync watcher fingerprint immediately so switching skins in HUD doesn't trigger a redundant 1.5s reload
    if let Ok(mut fp) = state.last_skins_fp.lock() {
        *fp = skins::skins_fingerprint();
    }
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, AppState>) {
    state.allow_exit.store(true, Ordering::SeqCst);
    append_app_log("lifecycle.log", "QUIT requested via HUD button");
    app.exit(0);
}

fn record_and_broadcast_update(app: &AppHandle, res: &updater::UpdateCheckResult, notify_toast: bool) {
    let st = app.state::<AppState>();
    if res.status != "error" {
        if let Ok(mut g) = st.latest_update.lock() {
            *g = Some(res.clone());
        }
    }
    if res.status == "available" {
        if let Some(ver) = res.latest_version.as_deref() {
            if let Ok(g) = st.update_item.lock() {
                if let Some(item) = g.as_ref() {
                    let _ = item.set_text(format!("Update Available ({ver})"));
                }
            }
        }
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
    append_app_log("lifecycle.log", &format!("FRONTEND [{k}] {d}"));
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
fn reload_skins(app: AppHandle, activate: Option<String>) -> Vec<ExternalSkin> {
    refresh_external_skins(&app, activate)
}

fn sync_tray_variant_submenu(app: &AppHandle, all_skins: &[ExternalSkin]) {
    let st = app.state::<AppState>();
    let active_char = active_character_of(&st);
    let scoped: Vec<&ExternalSkin> = all_skins
        .iter()
        .filter(|s| s.character.eq_ignore_ascii_case(&active_char))
        .collect();
    let found_ids: HashSet<String> = scoped.iter().map(|s| format!("var:{}", s.id)).collect();

    if let (Ok(sub_guard), Ok(mut items_guard)) =
        (st.variant_submenu.lock(), st.variant_menu_items.lock())
    {
        if let Some(sub) = sub_guard.as_ref() {
            let stale_keys: Vec<String> = items_guard
                .keys()
                .filter(|k| !found_ids.contains(*k))
                .cloned()
                .collect();
            for key in stale_keys {
                if let Some(item) = items_guard.remove(&key) {
                    let _ = sub.remove(&item);
                }
            }
            let mut insert_pos = 1 + items_guard.len();
            for skin in scoped {
                let menu_id = format!("var:{}", skin.id);
                if let Some(existing) = items_guard.get(&menu_id) {
                    let _ = existing.set_text(&skin.label);
                } else if let Ok(item) =
                    MenuItem::with_id(app, &menu_id, &skin.label, true, None::<&str>)
                {
                    let _ = sub.insert(&item, insert_pos);
                    insert_pos += 1;
                    items_guard.insert(menu_id, item);
                }
            }
        }
    };
}

fn apply_discovered_skins(app: &AppHandle, found: Vec<ExternalSkin>, activate: Option<String>) -> Vec<ExternalSkin> {
    sync_tray_variant_submenu(app, &found);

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
    let found = skins::discover_skins("skin://");
    apply_discovered_skins(app, found, activate)
}

/// Event-driven background skins watcher using OS-native directory change notifications
/// (`FindFirstChangeNotificationW` on Windows, 0% CPU while idle) so adding/updating/removing
/// skin files or `.active` hot-reloads instantaneously with zero polling overhead.
fn spawn_skins_watcher(app: AppHandle, last_skins_fp: Arc<Mutex<String>>) {
    let _ = std::thread::Builder::new()
        .name("skins-watcher".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
        let initial = skins::skins_fingerprint();
        if let Ok(mut fp) = last_skins_fp.lock() {
            *fp = initial;
        }

        let check_and_refresh = || {
            let (found, active, fp) = skins::discover_skins_with_fingerprint("skin://");
            let changed = {
                let mut guard = last_skins_fp.lock().unwrap_or_else(|e| e.into_inner());
                if *guard != fp {
                    *guard = fp;
                    true
                } else {
                    false
                }
            };
            if changed {
                let _ = apply_discovered_skins(&app, found, active);
            }
        };

        #[cfg(windows)]
        {
            use windows::core::HSTRING;
            use windows::Win32::Foundation::{HANDLE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT};
            use windows::Win32::Storage::FileSystem::{
                FindCloseChangeNotification, FindFirstChangeNotificationW,
                FindNextChangeNotification, FILE_NOTIFY_CHANGE_DIR_NAME,
                FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
            };
            use windows::Win32::System::Threading::WaitForMultipleObjects;

            let filter = FILE_NOTIFY_CHANGE_FILE_NAME
                | FILE_NOTIFY_CHANGE_DIR_NAME
                | FILE_NOTIFY_CHANGE_LAST_WRITE;

            loop {
                let mut watch_handles: Vec<HANDLE> = Vec::new();
                for root in skins::candidate_skin_roots() {
                    if !root.is_dir() {
                        continue;
                    }
                    let wide = HSTRING::from(root.as_os_str());
                    if let Ok(h) = unsafe { FindFirstChangeNotificationW(&wide, true, filter) } {
                        if !h.is_invalid() {
                            watch_handles.push(h);
                        }
                    }
                }

                if watch_handles.is_empty() {
                    std::thread::sleep(Duration::from_secs(5));
                    check_and_refresh();
                    continue;
                }

                loop {
                    let wait = unsafe { WaitForMultipleObjects(&watch_handles, false, 15_000) };
                    let idx = wait.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
                    if idx < watch_handles.len() {
                        // Brief debounce so multi-file skin installs coalesce into one reload
                        std::thread::sleep(Duration::from_millis(180));
                        let rearm_ok = unsafe { FindNextChangeNotification(watch_handles[idx]) }.is_ok();
                        check_and_refresh();
                        if !rearm_ok {
                            break;
                        }
                    } else if wait == WAIT_TIMEOUT {
                        // Only rescan when a candidate root directory was created or removed;
                        // existing roots are already monitored event-driven by FindFirstChangeNotificationW.
                        let cur_dirs = skins::candidate_skin_roots()
                            .into_iter()
                            .filter(|p| p.is_dir())
                            .count();
                        if cur_dirs != watch_handles.len() {
                            check_and_refresh();
                            break;
                        }
                    } else if wait == WAIT_FAILED || idx >= watch_handles.len() {
                        // Avoid 100% CPU tight spin if a watch handle became invalid
                        std::thread::sleep(Duration::from_secs(1));
                        break;
                    }
                }

                for h in watch_handles {
                    unsafe {
                        let _ = FindCloseChangeNotification(h);
                    }
                }
            }
        }

        #[cfg(not(windows))]
        {
            loop {
                std::thread::sleep(Duration::from_millis(2000));
                check_and_refresh();
            }
        }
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

#[cfg(windows)]
fn is_autostart_enabled() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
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
    unsafe { RegQueryValueExW(hkey, w!("AgentCompanion"), None, None, None, None).is_ok() }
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
    rim_wake: Arc<WakeSignal>,
    audio_wake: Arc<WakeSignal>,
) {
    let _ = std::thread::Builder::new()
        .name("cursor-poller".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            #[cfg(windows)]
            let mut desktop_probe = VirtualDesktopProbe::new();

            let mut last_pt: Option<(i32, i32)> = None;
            let mut last_win_rect: Option<(i32, i32, u32, u32)> = None;
            let mut last_scale: f64 = 0.0;
            let mut last_inside_window = false;
            let mut idle_ticks: u32 = 0;
            let mut desktop_check_ticks: u32 = 0;
            let mut last_visible_state = true;
            let mut on_current_desktop = true;

            loop {
                let state_code = hub.current_state_code();
                let sleep_ms = if !last_visible_state {
                    450
                } else if state_code == STATE_SLEEPING && !last_inside_window {
                    200
                } else if state_code == STATE_DROWSY || idle_ticks > 25 {
                    100
                } else {
                    33
                };
                std::thread::sleep(Duration::from_millis(sleep_ms));

                let Some(win) = app.get_webview_window("main") else {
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
                    rim_wake.notify();
                    audio_wake.notify();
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

                // While sleeping with cursor already outside the widget, skip redundant IPC updates
                // (still emit once on inside -> outside exit so click-through re-engages cleanly)
                if state_code == STATE_SLEEPING && !inside && !was_inside && !rect_changed {
                    continue;
                }

                let cx_phys = w_phys * 0.5;
                let cy_phys = h_phys * 0.35;
                let dx_px = rel_x_phys - cx_phys;
                let dy_px = rel_y_phys - cy_phys;
                let dist_px = (dx_px * dx_px + dy_px * dy_px).sqrt();
                let dx_norm = dx_px / (w_phys * 0.5).max(1.0);
                let dy_norm = dy_px / (h_phys * 0.5).max(1.0);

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
    let hub = StateHub::new();
    let init_settings = load_persisted_settings();
    let move_unlocked = Arc::new(AtomicBool::new(false));
    let all_desktops = Arc::new(AtomicBool::new(init_settings.all_desktops));
    let lang_ko = Arc::new(AtomicBool::new(init_settings.lang.eq_ignore_ascii_case("ko")));
    let ambient_rim_enabled = Arc::new(AtomicBool::new(init_settings.ambient_rim));
    let ambient_rim_rgba = Arc::new(Mutex::new([0.48f32, 0.58f32, 0.72f32, 0.24f32]));
    let audio_reactive_enabled = Arc::new(AtomicBool::new(init_settings.audio_reactive));
    let init_active_char = init_settings.character.clone();
    let window_visible = Arc::new(AtomicBool::new(true));
    let rim_wake = Arc::new(WakeSignal::new());
    let audio_wake = Arc::new(WakeSignal::new());
    let setup_all_desktops = Arc::clone(&all_desktops);
    let setup_ambient_rim = Arc::clone(&ambient_rim_enabled);
    let setup_audio_reactive = Arc::clone(&audio_reactive_enabled);
    let poller_all_desktops = Arc::clone(&all_desktops);
    let poller_visible = Arc::clone(&window_visible);
    let poller_rim_wake = Arc::clone(&rim_wake);
    let poller_audio_wake = Arc::clone(&audio_wake);
    let rim_hub = Arc::clone(&hub);
    let rim_enabled_worker = Arc::clone(&ambient_rim_enabled);
    let rim_visible_worker = Arc::clone(&window_visible);
    let rim_wake_worker = Arc::clone(&rim_wake);
    let rim_rgba_worker = Arc::clone(&ambient_rim_rgba);
    let audio_enabled_worker = Arc::clone(&audio_reactive_enabled);
    let audio_visible_worker = Arc::clone(&window_visible);
    let audio_wake_worker = Arc::clone(&audio_wake);
    let poller_hub = Arc::clone(&hub);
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
            lang_ko: Arc::clone(&lang_ko),
            ambient_rim_enabled: Arc::clone(&ambient_rim_enabled),
            ambient_rim_rgba: Arc::clone(&ambient_rim_rgba),
            audio_reactive_enabled: Arc::clone(&audio_reactive_enabled),
            window_visible: Arc::clone(&window_visible),
            rim_wake: Arc::clone(&rim_wake),
            audio_wake: Arc::clone(&audio_wake),
            allow_exit: Arc::clone(&allow_exit),
            last_skins_fp,
            latest_update: Arc::new(Mutex::new(None)),
            move_item: Mutex::new(None),
            all_desktops_item: Mutex::new(None),
            ambient_rim_item: Mutex::new(None),
            audio_reactive_item: Mutex::new(None),
            autostart_item: Mutex::new(None),
            hook_item: Mutex::new(None),
            codex_hook_item: Mutex::new(None),
            update_item: Mutex::new(None),
            variant_submenu: Mutex::new(None),
            variant_menu_items: Mutex::new(HashMap::new()),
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
            start_window_drag,
            start_window_resize,
            set_window_size,
            sync_move_unlocked,
            get_bridge_state,
            list_external_skins,
            read_skin_layer,
            set_active_skin,
            get_active_character,
            set_active_character,
            open_skins_folder,
            reload_skins,
            set_language,
            get_settings,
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

            // 3. Build System Tray menu (characters + standard & external skins)
            let char_shark =
                MenuItem::with_id(app, "char:mecha_shark", "Mecha-Shark", true, None::<&str>)?;
            let char_quasar =
                MenuItem::with_id(app, "char:quasar", "Quasar", true, None::<&str>)?;
            let sub_char =
                Submenu::with_items(app, "Character", true, &[&char_shark, &char_quasar])?;

            let var_std = MenuItem::with_id(app, "var:standard", "standard", true, None::<&str>)?;
            let sub_variant = Submenu::new(app, "Character Variant", true)?;
            sub_variant.append(&var_std)?;

            let mut added_items = HashMap::new();
            for skin in skins::discover_skins("skin://") {
                if !skin.character.eq_ignore_ascii_case(&init_active_char) {
                    continue;
                }
                let menu_id = format!("var:{}", skin.id);
                let item = MenuItem::with_id(app, &menu_id, &skin.label, true, None::<&str>)?;
                sub_variant.append(&item)?;
                added_items.insert(menu_id, item);
            }
            let skins_sep = PredefinedMenuItem::separator(app)?;
            let skins_reload =
                MenuItem::with_id(app, "skins_reload", "Reload Skins", true, None::<&str>)?;
            let skins_open = MenuItem::with_id(
                app,
                "skins_open",
                "Open Skins Folder...",
                true,
                None::<&str>,
            )?;
            sub_variant.append(&skins_sep)?;
            sub_variant.append(&skins_reload)?;
            sub_variant.append(&skins_open)?;

            let cam_full = MenuItem::with_id(app, "cam_full", "Full Body", true, None::<&str>)?;
            let cam_upper = MenuItem::with_id(app, "cam_upper", "Upper Body", true, None::<&str>)?;
            let cam_face = MenuItem::with_id(app, "cam_face", "Face Focus", true, None::<&str>)?;
            let sub_cam =
                Submenu::with_items(app, "Camera Framing", true, &[&cam_full, &cam_upper, &cam_face])?;

            let sfx_mute = MenuItem::with_id(app, "sfx_mute", "Mute", true, None::<&str>)?;
            let sfx_alerts = MenuItem::with_id(app, "sfx_alerts", "Alerts", true, None::<&str>)?;
            let sfx_all = MenuItem::with_id(app, "sfx_all", "All", true, None::<&str>)?;
            let sub_sfx = Submenu::with_items(
                app,
                "Sound Effects (SFX)",
                true,
                &[&sfx_mute, &sfx_alerts, &sfx_all],
            )?;

            let fps_120 = MenuItem::with_id(app, "fps_120", "120 fps Auto", true, None::<&str>)?;
            let fps_60 = MenuItem::with_id(app, "fps_60", "60 fps Smooth", true, None::<&str>)?;
            let fps_30 = MenuItem::with_id(app, "fps_30", "30 fps Eco", true, None::<&str>)?;
            let sub_fps =
                Submenu::with_items(app, "Performance", true, &[&fps_120, &fps_60, &fps_30])?;

            let lang_en = MenuItem::with_id(app, "lang_en", "English", true, None::<&str>)?;
            let lang_ko_item = MenuItem::with_id(app, "lang_ko", "한국어", true, None::<&str>)?;
            let sub_lang = Submenu::with_items(app, "Language", true, &[&lang_en, &lang_ko_item])?;

            let toggle_hud = MenuItem::with_id(app, "toggle_hud", "Toggle HUD (H)", true, None::<&str>)?;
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
            let all_desktops_item = CheckMenuItem::with_id(
                app,
                "toggle_all_desktops",
                "Show on All Desktops",
                true,
                init_all_desktops,
                None::<&str>,
            )?;
            let ambient_rim_item = CheckMenuItem::with_id(
                app,
                "toggle_ambient_rim",
                "Ambient Rim Light",
                true,
                setup_ambient_rim.load(Ordering::Relaxed),
                None::<&str>,
            )?;
            let audio_reactive_item = CheckMenuItem::with_id(
                app,
                "toggle_audio_reactive",
                "Audio Reactive",
                true,
                setup_audio_reactive.load(Ordering::Relaxed),
                None::<&str>,
            )?;

            let autostart_item = CheckMenuItem::with_id(
                app,
                "toggle_autostart",
                "Start with Windows",
                true,
                is_autostart_enabled(),
                None::<&str>,
            )?;
            let hook_item = CheckMenuItem::with_id(
                app,
                "toggle_hook",
                "Antigravity Global Hook",
                true,
                hook::is_global_hook_installed(),
                None::<&str>,
            )?;
            let codex_hook_item = CheckMenuItem::with_id(
                app,
                "toggle_codex_hook",
                "Codex Global Hook",
                true,
                hook::is_codex_hook_installed(),
                None::<&str>,
            )?;
            let sub_hooks = Submenu::with_items(
                app,
                "Hooks",
                true,
                &[&hook_item, &codex_hook_item],
            )?;
            let update_item = MenuItem::with_id(
                app,
                "check_updates",
                "Check for Updates...",
                true,
                None::<&str>,
            )?;

            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            {
                let st = app.state::<AppState>();
                if let Ok(mut g) = st.move_item.lock() {
                    *g = Some(move_item.clone());
                }
                if let Ok(mut g) = st.all_desktops_item.lock() {
                    *g = Some(all_desktops_item.clone());
                }
                if let Ok(mut g) = st.ambient_rim_item.lock() {
                    *g = Some(ambient_rim_item.clone());
                }
                if let Ok(mut g) = st.audio_reactive_item.lock() {
                    *g = Some(audio_reactive_item.clone());
                }
                if let Ok(mut g) = st.autostart_item.lock() {
                    *g = Some(autostart_item.clone());
                }
                if let Ok(mut g) = st.hook_item.lock() {
                    *g = Some(hook_item.clone());
                }
                if let Ok(mut g) = st.codex_hook_item.lock() {
                    *g = Some(codex_hook_item.clone());
                }
                if let Ok(mut g) = st.update_item.lock() {
                    *g = Some(update_item.clone());
                }
                if let Ok(mut g) = st.variant_submenu.lock() {
                    *g = Some(sub_variant.clone());
                }
                if let Ok(mut g) = st.variant_menu_items.lock() {
                    *g = added_items;
                };
            }

            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let sep3 = PredefinedMenuItem::separator(app)?;

            let menu = Menu::with_items(
                app,
                &[
                    &sub_char,
                    &sub_variant,
                    &sub_cam,
                    &sub_sfx,
                    &sub_fps,
                    &sub_lang,
                    &sep1,
                    &toggle_hud,
                    &move_item,
                    &all_desktops_item,
                    &ambient_rim_item,
                    &audio_reactive_item,
                    &reset_pos,
                    &sep2,
                    &autostart_item,
                    &sub_hooks,
                    &update_item,
                    &sep3,
                    &quit,
                ],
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
                            st.rim_wake.notify();
                            st.audio_wake.notify();
                        }
                    }
                })
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    if let Some(char_id) = id.strip_prefix("char:") {
                        let clean = sanitize_char_id(char_id);
                        update_persisted_settings(&app.state::<AppState>(), |s| s.character = clean.clone());
                        sync_tray_variant_submenu(app, &skins::discover_skins("skin://"));
                        emit_tray_cmd(app, json!({"type": "character", "value": clean}));
                        return;
                    }
                    if let Some(var_id) = id.strip_prefix("var:") {
                        emit_tray_cmd(app, json!({"type": "variant", "value": var_id}));
                        return;
                    }
                    match id {
                        "skins_reload" => {
                            let found = refresh_external_skins(app, None);
                            let is_ko = app.state::<AppState>().lang_ko.load(Ordering::Relaxed);
                            let text = if is_ko {
                                format!("스킨 {}개 감지됨", found.len())
                            } else {
                                format!("{} skin(s) detected", found.len())
                            };
                            emit_tray_cmd(app, json!({ "type": "notify", "text": text }));
                        }
                        "skins_open" => {
                            let _ = open_skins_folder();
                        }
                        "lang_en" => {
                            let st = app.state::<AppState>();
                            st.lang_ko.store(false, Ordering::Relaxed);
                            update_persisted_settings(&st, |s| s.lang = "en".to_string());
                            emit_tray_cmd(app, json!({"type": "lang", "value": "en"}));
                        }
                        "lang_ko" => {
                            let st = app.state::<AppState>();
                            st.lang_ko.store(true, Ordering::Relaxed);
                            update_persisted_settings(&st, |s| s.lang = "ko".to_string());
                            emit_tray_cmd(app, json!({"type": "lang", "value": "ko"}));
                        }
                        "cam_full" => emit_tray_cmd(app, json!({"type": "camera", "value": "full"})),
                        "cam_upper" => emit_tray_cmd(app, json!({"type": "camera", "value": "upper"})),
                        "cam_face" => emit_tray_cmd(app, json!({"type": "camera", "value": "face"})),
                        "sfx_mute" => emit_tray_cmd(app, json!({"type": "sfx", "value": "mute"})),
                        "sfx_alerts" => emit_tray_cmd(app, json!({"type": "sfx", "value": "alerts"})),
                        "sfx_all" => emit_tray_cmd(app, json!({"type": "sfx", "value": "all"})),
                        "fps_30" => emit_tray_cmd(app, json!({"type": "fps", "value": 30})),
                        "fps_60" => emit_tray_cmd(app, json!({"type": "fps", "value": 60})),
                        "fps_120" => emit_tray_cmd(app, json!({"type": "fps", "value": 120})),
                        "toggle_hud" => emit_tray_cmd(app, json!({"type": "toggle_hud"})),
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
                        "toggle_all_desktops" => {
                            let st = app.state::<AppState>();
                            let next = !st.all_desktops.load(Ordering::Relaxed);
                            st.all_desktops.store(next, Ordering::Relaxed);
                            update_persisted_settings(&st, |s| s.all_desktops = next);
                            if let Ok(g) = st.all_desktops_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(next);
                                }
                            }
                            if let Some(win) = app.get_webview_window("main") {
                                apply_all_desktops_setting(&win, next);
                                if next {
                                    st.window_visible.store(true, Ordering::Release);
                                    st.rim_wake.notify();
                                    st.audio_wake.notify();
                                    let _ = win.emit("window:visibility", json!({ "visible": true }));
                                }
                            }
                            let is_ko = st.lang_ko.load(Ordering::Relaxed);
                            let msg = match (is_ko, next) {
                                (true, true) => "모든 가상 데스크톱에 표시하도록 설정했습니다.",
                                (true, false) => "현재 가상 데스크톱에만 표시하도록 설정했습니다.",
                                (false, true) => "Now visible on all virtual desktops.",
                                (false, false) => "Confined to the current virtual desktop.",
                            };
                            emit_tray_cmd(app, json!({"type": "notify", "text": msg}));
                        }
                        "toggle_ambient_rim" => {
                            let st = app.state::<AppState>();
                            let next = !st.ambient_rim_enabled.load(Ordering::Acquire);
                            st.ambient_rim_enabled.store(next, Ordering::Release);
                            st.rim_wake.notify();
                            update_persisted_settings(&st, |s| s.ambient_rim = next);
                            if let Ok(g) = st.ambient_rim_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(next);
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "ambient_rim", "value": next}));
                        }
                        "toggle_audio_reactive" => {
                            let st = app.state::<AppState>();
                            let next = !st.audio_reactive_enabled.load(Ordering::Acquire);
                            st.audio_reactive_enabled.store(next, Ordering::Release);
                            st.audio_wake.notify();
                            update_persisted_settings(&st, |s| s.audio_reactive = next);
                            if let Ok(g) = st.audio_reactive_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(next);
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "audio_reactive", "value": next}));
                        }
                        "reset_pos" => {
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
                        "toggle_autostart" => {
                            let next = !is_autostart_enabled();
                            let is_ko = app.state::<AppState>().lang_ko.load(Ordering::Relaxed);
                            let msg = match set_autostart_enabled(next) {
                                Ok(_) => match (is_ko, next) {
                                    (true, true) => "Windows 시작 시 자동 실행을 켰습니다.".to_string(),
                                    (true, false) => "Windows 시작 시 자동 실행을 껐습니다.".to_string(),
                                    (false, true) => "Enabled Start with Windows.".to_string(),
                                    (false, false) => "Disabled Start with Windows.".to_string(),
                                },
                                Err(e) => if is_ko {
                                    format!("자동 실행 설정 실패: {e}")
                                } else {
                                    format!("Autostart update failed: {e}")
                                },
                            };
                            let st = app.state::<AppState>();
                            if let Ok(g) = st.autostart_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(is_autostart_enabled());
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "notify", "text": msg}));
                        }
                        "toggle_hook" => {
                            let installed = hook::is_global_hook_installed();
                            let is_ko = app.state::<AppState>().lang_ko.load(Ordering::Relaxed);
                            let res = if installed {
                                hook::uninstall_global_hook()
                            } else {
                                hook::install_global_hook()
                            };
                            let msg = match res {
                                Ok(m) => {
                                    if is_ko {
                                        m
                                    } else if installed {
                                        "Removed Antigravity global hook.".to_string()
                                    } else {
                                        "Installed Antigravity global hook (~/.gemini/config/hooks.json).".to_string()
                                    }
                                }
                                Err(e) => if is_ko {
                                    format!("훅 설정 실패: {e}")
                                } else {
                                    format!("Hook setup failed: {e}")
                                },
                            };
                            let st = app.state::<AppState>();
                            if let Ok(g) = st.hook_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(hook::is_global_hook_installed());
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "notify", "text": msg}));
                        }
                        "toggle_codex_hook" => {
                            let installed = hook::is_codex_hook_installed();
                            let is_ko = app.state::<AppState>().lang_ko.load(Ordering::Relaxed);
                            let res = if installed {
                                hook::uninstall_codex_hook()
                            } else {
                                hook::install_codex_hook()
                            };
                            let msg = match res {
                                Ok(m) => {
                                    if is_ko {
                                        m
                                    } else if installed {
                                        "Removed Codex global hook.".to_string()
                                    } else {
                                        "Installed Codex global hook (~/.codex/hooks.json).".to_string()
                                    }
                                }
                                Err(e) => if is_ko {
                                    format!("Codex 훅 설정 실패: {e}")
                                } else {
                                    format!("Codex hook setup failed: {e}")
                                },
                            };
                            let st = app.state::<AppState>();
                            if let Ok(g) = st.codex_hook_item.lock() {
                                if let Some(item) = g.as_ref() {
                                    let _ = item.set_checked(hook::is_codex_hook_installed());
                                }
                            }
                            emit_tray_cmd(app, json!({"type": "notify", "text": msg}));
                        }
                        "check_updates" => {
                            let cached_url = app
                                .state::<AppState>()
                                .latest_update
                                .lock()
                                .ok()
                                .and_then(|g| {
                                    g.as_ref()
                                        .filter(|r| r.status == "available")
                                        .map(|r| r.release_url.clone())
                                });
                            if let Some(url) = cached_url {
                                let _ = updater::open_release_url(Some(&url));
                            } else {
                                let handle = app.clone();
                                tauri::async_runtime::spawn(async move {
                                    let res = tokio::task::spawn_blocking(
                                        updater::check_latest_release,
                                    )
                                    .await
                                    .unwrap_or_else(|_| updater::UpdateCheckResult {
                                        status: "error".to_string(),
                                        current_version: updater::current_app_version(),
                                        latest_version: None,
                                        release_url: updater::RELEASES_LATEST_URL.to_string(),
                                    });
                                    record_and_broadcast_update(&handle, &res, true);
                                    if res.status != "available" {
                                        let is_ko = handle
                                            .state::<AppState>()
                                            .lang_ko
                                            .load(Ordering::Relaxed);
                                        let text = match (is_ko, res.status.as_str()) {
                                            (true, "up_to_date") => format!(
                                                "현재 최신 버전(v{})을 사용 중입니다.",
                                                res.current_version
                                            ),
                                            (false, "up_to_date") => format!(
                                                "You are on the latest version (v{}).",
                                                res.current_version
                                            ),
                                            (true, _) => {
                                                "업데이트를 확인하지 못했습니다.".to_string()
                                            }
                                            (false, _) => "Could not check for updates.".to_string(),
                                        };
                                        emit_tray_cmd(
                                            &handle,
                                            json!({ "type": "notify", "text": text }),
                                        );
                                    }
                                });
                            }
                        }
                        "quit" => {
                            app.state::<AppState>().allow_exit.store(true, Ordering::SeqCst);
                            append_app_log("lifecycle.log", "QUIT requested via Tray menu");
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .build(app)?;

            // 4. Start adaptive Win32 cursor gaze & virtual-desktop poller + ambient rim sampler + OS-native skins watcher
            spawn_global_cursor_poller(
                app_handle.clone(),
                poller_hub,
                poller_all_desktops,
                poller_visible,
                poller_rim_wake,
                poller_audio_wake,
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

            // 5. Silent non-blocking startup update check (read-only GitHub Releases tag lookup)
            let upd_handle = app_handle;
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(3500)).await;
                if let Ok(res) = tokio::task::spawn_blocking(updater::check_latest_release).await {
                    if res.status == "available" {
                        record_and_broadcast_update(&upd_handle, &res, true);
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
