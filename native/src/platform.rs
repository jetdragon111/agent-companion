//! Windows native OS integration: DirectComposition visual host, single-instance Named Mutex,
//! crash.log panic hook, prefs persistence, Win32 resize/cursor/virtual-desktop helpers,
//! Start-with-Windows registry toggle, and OS-native `FindFirstChangeNotificationW` skins watcher.

use crate::skins;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct UserPrefs {
    pub camera_preset: String,
    pub custom_camera: Option<[f32; 3]>,
    pub sfx_mode: String,
    pub sfx_volume: f32,
    pub target_fps: u32,
    pub suit_smooth: f32,
    pub suit_pattern: f32,
    pub backdrop: String,
    pub window_size: Option<[u32; 2]>,
    pub all_desktops: bool,
    pub active_variant: String,
    pub lang: String,
}

impl Default for UserPrefs {
    fn default() -> Self {
        Self {
            camera_preset: "upper".to_string(),
            custom_camera: None,
            sfx_mode: "alerts".to_string(),
            sfx_volume: 0.55,
            target_fps: 60,
            suit_smooth: 0.78,
            suit_pattern: 0.65,
            backdrop: "transparent".to_string(),
            window_size: None,
            all_desktops: false,
            active_variant: "standard".to_string(),
            lang: "en".to_string(),
        }
    }
}

pub fn app_data_dir() -> Option<PathBuf> {
    skins::user_skins_dir().and_then(|d| d.parent().map(|p| p.to_path_buf()))
}

pub fn load_prefs() -> UserPrefs {
    let Some(dir) = app_data_dir() else {
        return UserPrefs::default();
    };
    let path = dir.join("native_prefs.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_prefs(prefs: &UserPrefs) {
    let Some(dir) = app_data_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(dir.join("native_prefs.json"), json);
    }
}

pub fn append_app_log(filename: &str, line: &str) {
    let Some(dir) = app_data_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    let log_path = dir.join(filename);
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 65_536 {
            let _ = std::fs::remove_file(&log_path);
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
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

pub fn install_panic_logger() {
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

#[cfg(windows)]
pub struct SingleInstanceGuard {
    handle: windows::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl SingleInstanceGuard {
    pub fn acquire() -> Option<Self> {
        use windows::core::w;
        use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
        use windows::Win32::System::Threading::CreateMutexW;

        let handle = unsafe {
            CreateMutexW(
                None,
                false,
                w!("Local\\MechaSharkCompanion_SingleInstance_v1"),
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
pub struct SingleInstanceGuard;

#[cfg(not(windows))]
impl SingleInstanceGuard {
    pub fn acquire() -> Option<Self> {
        Some(Self)
    }
}

/// DirectComposition visual tree backing a hardware-accelerated per-pixel transparent DX12 swapchain.
#[cfg(windows)]
pub struct DirectCompositionHost {
    device: windows::Win32::Graphics::DirectComposition::IDCompositionDevice,
    _target: windows::Win32::Graphics::DirectComposition::IDCompositionTarget,
    visual: windows::Win32::Graphics::DirectComposition::IDCompositionVisual,
}

#[cfg(windows)]
impl DirectCompositionHost {
    pub fn new(hwnd_raw: isize) -> Option<Self> {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::DirectComposition::{
            DCompositionCreateDevice, IDCompositionDevice,
        };

        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        let device: IDCompositionDevice = unsafe { DCompositionCreateDevice(None) }.ok()?;
        let target = unsafe { device.CreateTargetForHwnd(hwnd, true) }.ok()?;
        let visual = unsafe { device.CreateVisual() }.ok()?;
        unsafe {
            target.SetRoot(&visual).ok()?;
            device.Commit().ok()?;
        }
        Some(Self {
            device,
            _target: target,
            visual,
        })
    }

    pub fn visual_raw(&self) -> *mut core::ffi::c_void {
        use windows::core::Interface;
        self.visual.as_raw()
    }

    pub fn commit(&self) {
        unsafe {
            let _ = self.device.Commit();
        }
    }
}

#[cfg(windows)]
pub fn hwnd_from_window(window: &winit::window::Window) -> Option<isize> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let handle = window.window_handle().ok()?;
    match handle.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get()),
        _ => None,
    }
}

#[cfg(windows)]
pub fn get_global_cursor_pos() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } != 0 {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(windows)]
pub fn capture_mouse(hwnd_raw: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::SetCapture;
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe {
        let _ = SetCapture(hwnd);
    }
}

#[cfg(not(windows))]
pub fn capture_mouse(_hwnd_raw: isize) {}

#[cfg(windows)]
pub fn release_mouse_capture() {
    use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
    unsafe {
        let _ = ReleaseCapture();
    }
}

#[cfg(not(windows))]
pub fn release_mouse_capture() {}

#[cfg(windows)]
pub fn is_window_capturing_mouse(hwnd_raw: isize) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::GetCapture;
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe { GetCapture() == hwnd }
}

#[cfg(not(windows))]
pub fn is_window_capturing_mouse(_hwnd_raw: isize) -> bool {
    false
}

#[cfg(windows)]
pub fn any_mouse_button_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
    };
    unsafe {
        (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_MBUTTON.0 as i32) as u16 & 0x8000) != 0
    }
}

#[cfg(not(windows))]
pub fn any_mouse_button_down() -> bool {
    false
}

#[cfg(windows)]
pub fn live_modifier_keys() -> (bool, bool, bool) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
    };
    unsafe {
        let ctrl = (GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0;
        let shift = (GetAsyncKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0;
        let alt = (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000) != 0;
        (ctrl, shift, alt)
    }
}

#[cfg(not(windows))]
pub fn live_modifier_keys() -> (bool, bool, bool) {
    (false, false, false)
}

#[cfg(windows)]
pub fn start_native_resize(hwnd_raw: isize, wmsz: usize) {
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
    use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, SC_SIZE, WM_SYSCOMMAND};
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe {
        let _ = ReleaseCapture();
        let _ = PostMessageW(
            Some(hwnd),
            WM_SYSCOMMAND,
            WPARAM((SC_SIZE as usize) + wmsz),
            LPARAM(0),
        );
    }
}

#[cfg(windows)]
pub fn set_window_click_through(hwnd_raw: isize, ignore: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, SetWindowLongW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    let mask = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as i32;
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        let next = if ignore { style | mask } else { style & !mask };
        if next != style {
            let _ = SetWindowLongW(hwnd, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

#[cfg(windows)]
pub fn set_window_all_desktops(hwnd_raw: isize, all_desktops: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, SetWindowLongW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_TOOLWINDOW,
    };
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        let next = if all_desktops {
            style | (WS_EX_TOOLWINDOW.0 as i32)
        } else {
            style & !(WS_EX_TOOLWINDOW.0 as i32)
        };
        if next != style {
            let _ = SetWindowLongW(hwnd, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

#[cfg(windows)]
pub fn primary_work_area() -> Option<(i32, i32, i32, i32)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETWORKAREA, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };
    let mut rc = RECT::default();
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some(&mut rc as *mut RECT as *mut core::ffi::c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    if ok.is_ok() {
        Some((rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top))
    } else {
        None
    }
}

#[cfg(windows)]
pub struct VirtualDesktopProbe {
    vdm: Option<windows::Win32::UI::Shell::IVirtualDesktopManager>,
    com_inited: bool,
}

#[cfg(windows)]
impl VirtualDesktopProbe {
    pub fn new() -> Self {
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
        let com_inited = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let vdm = unsafe {
            CoCreateInstance::<_, IVirtualDesktopManager>(
                &VirtualDesktopManager,
                None,
                CLSCTX_INPROC_SERVER,
            )
        }
        .ok();
        Self { vdm, com_inited }
    }

    pub fn is_on_current_desktop(&self, hwnd_raw: isize) -> bool {
        use windows::Win32::Foundation::HWND;
        let Some(ref vdm) = self.vdm else {
            return true;
        };
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        unsafe { vdm.IsWindowOnCurrentVirtualDesktop(hwnd) }
            .map(|b| b.as_bool())
            .unwrap_or(true)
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

#[cfg(windows)]
pub fn is_autostart_enabled() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(run) = hkcu.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run") else {
        return false;
    };
    run.get_value::<String, _>("MechaSharkCompanion").is_ok()
}

#[cfg(windows)]
pub fn set_autostart_enabled(enable: bool) -> Result<String, String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_WRITE};
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let run = hkcu
        .open_subkey_with_flags("Software\\Microsoft\\Windows\\CurrentVersion\\Run", KEY_WRITE)
        .map_err(|e| e.to_string())?;
    if enable {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let val = format!("\"{}\"", exe.to_string_lossy());
        run.set_value("MechaSharkCompanion", &val)
            .map_err(|e| e.to_string())?;
        Ok("enabled".to_string())
    } else {
        let _ = run.delete_value("MechaSharkCompanion");
        Ok("disabled".to_string())
    }
}

pub fn open_skins_folder() {
    if let Ok(dir) = skins::ensure_user_skins_dir() {
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("explorer.exe").arg(&dir).spawn();
        }
    }
}

/// Spawn OS-native directory change watcher (`FindFirstChangeNotificationW`, 0% idle CPU).
pub fn spawn_skins_watcher<F>(last_skins_fp: std::sync::Arc<std::sync::Mutex<String>>, on_changed: F)
where
    F: Fn(Option<String>) + Send + 'static,
{
    std::thread::spawn(move || {
        {
            let initial = skins::skins_fingerprint();
            if let Ok(mut guard) = last_skins_fp.lock() {
                *guard = initial;
            }
        }

        let check_and_fire = || {
            let fp = skins::skins_fingerprint();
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
                on_changed(skins::read_active_skin());
            }
        };

        #[cfg(windows)]
        {
            use windows::core::HSTRING;
            use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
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
                let mut handles: Vec<HANDLE> = Vec::new();
                for root in skins::candidate_skin_roots() {
                    if !root.is_dir() {
                        continue;
                    }
                    let wide = HSTRING::from(root.as_os_str());
                    if let Ok(h) = unsafe { FindFirstChangeNotificationW(&wide, true, filter) } {
                        if !h.is_invalid() {
                            handles.push(h);
                        }
                    }
                }
                if handles.is_empty() {
                    std::thread::sleep(Duration::from_secs(5));
                    check_and_fire();
                    continue;
                }
                loop {
                    let wait = unsafe { WaitForMultipleObjects(&handles, false, 15_000) };
                    let idx = wait.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
                    if idx < handles.len() {
                        std::thread::sleep(Duration::from_millis(180));
                        let ok = unsafe { FindNextChangeNotification(handles[idx]) }.is_ok();
                        check_and_fire();
                        if !ok {
                            break;
                        }
                    } else {
                        check_and_fire();
                        let cur_dirs = skins::candidate_skin_roots()
                            .into_iter()
                            .filter(|p| p.is_dir())
                            .count();
                        if cur_dirs != handles.len() {
                            break;
                        }
                    }
                }
                for h in handles {
                    unsafe {
                        let _ = FindCloseChangeNotification(h);
                    }
                }
            }
        }
    });
}
