use crate::bridge::{StateHub, STATE_DROWSY, STATE_SLEEPING};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const ENTER_DEBOUNCE_MS: u64 = 300;
const EXIT_DEBOUNCE_MS: u64 = 150;
const ACTIVE_POLL_MS: u32 = 400;
const RESTING_POLL_MS: u32 = 1000;
const RECT_TOLERANCE_PX: i32 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct FullscreenPayload {
    pub active: bool,
    #[serde(rename = "exclusiveD3d")]
    pub exclusive_d3d: bool,
    pub hwnd: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RectI {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl RectI {
    pub fn width(self) -> i32 {
        (self.right - self.left).max(0)
    }

    pub fn height(self) -> i32 {
        (self.bottom - self.top).max(0)
    }

    pub fn center_x(self) -> i64 {
        (self.left as i64 + self.right as i64) / 2
    }

    pub fn covers_within(self, target: RectI, tol: i32) -> bool {
        if self.width() <= 0 || self.height() <= 0 || target.width() <= 0 || target.height() <= 0 {
            return false;
        }
        self.left <= target.left.saturating_add(tol)
            && self.top <= target.top.saturating_add(tol)
            && self.right >= target.right.saturating_sub(tol)
            && self.bottom >= target.bottom.saturating_sub(tol)
    }
}

/// Split the monitor vertically in half: left half retreats to `"left"`, right half to `"right"`.
pub fn choose_retreat_edge(win_rect: RectI, mon_rect: RectI) -> &'static str {
    if win_rect.center_x() < mon_rect.center_x() {
        "left"
    } else {
        "right"
    }
}

/// Compute flush physical `(x, y)` coordinates docked to the chosen monitor border (`"left"` or `"right"`),
/// clamping vertically inside `clamp_rect` (typically `rcMonitor` during fullscreen, `rcWork` otherwise).
pub fn compute_docked_position(win_rect: RectI, mon_rect: RectI, clamp_rect: RectI, edge: &str) -> (i32, i32) {
    let w = win_rect.width().max(1);
    let h = win_rect.height().max(1);
    let x = if edge == "left" {
        mon_rect.left
    } else {
        mon_rect.right.saturating_sub(w)
    };
    let max_y = clamp_rect.bottom.saturating_sub(h).max(clamp_rect.top);
    let y = win_rect.top.clamp(clamp_rect.top, max_y);
    (x, y)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotificationState {
    AcceptsNotifications,
    Busy,
    RunningD3dFullScreen,
    PresentationMode,
    Other,
}

#[derive(Clone, Debug)]
pub struct ForegroundWindowInfo {
    pub hwnd: u64,
    pub class_name: String,
    pub visible: bool,
    pub minimized: bool,
    pub cloaked: bool,
    pub zoomed: bool,
    pub has_caption: bool,
    pub is_overlay: bool,
    pub rect: RectI,
    pub same_monitor: bool,
    pub is_self: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FullscreenEval {
    /// Transient shell/taskbar/Alt-Tab/transparent overlay or our own companion HWND — preserve current fullscreen state.
    Ignore,
    NotFullscreen,
    Fullscreen { exclusive_d3d: bool, hwnd: u64 },
}

/// Pure helper classifying extended Win32 window styles belonging to transparent desktop overlays
/// (e.g. Bongo Cat, desktop pets, Rainmeter, HUD widgets) that should never trigger fullscreen hide.
pub fn is_transparent_overlay_ex_style(ex_style: u32) -> bool {
    const WS_EX_TOPMOST_BIT: u32 = 0x0000_0008;
    const WS_EX_TRANSPARENT_BIT: u32 = 0x0000_0020;
    const WS_EX_TOOLWINDOW_BIT: u32 = 0x0000_0080;
    const WS_EX_LAYERED_BIT: u32 = 0x0008_0000;
    const WS_EX_NOREDIRECTIONBITMAP_BIT: u32 = 0x0020_0000;
    const WS_EX_NOACTIVATE_BIT: u32 = 0x0800_0000;

    let tool_or_clickthrough =
        (ex_style & (WS_EX_TOOLWINDOW_BIT | WS_EX_TRANSPARENT_BIT | WS_EX_NOACTIVATE_BIT)) != 0;
    let layered = (ex_style & WS_EX_LAYERED_BIT) != 0;
    let topmost_dcomp_overlay =
        (ex_style & WS_EX_NOREDIRECTIONBITMAP_BIT) != 0 && (ex_style & WS_EX_TOPMOST_BIT) != 0;
    tool_or_clickthrough || layered || topmost_dcomp_overlay
}

fn is_transient_shell_class(class_name: &str) -> bool {
    matches!(
        class_name,
        "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "NotifyIconOverflowWindow"
            | "TopLevelWindowForOverflowXamlIsland"
            | "MultitaskingViewFrame"
            | "TaskSwitcherWnd"
            | "TaskSwitcherOverlayWnd"
            | "XamlExplorerHostIslandWindow"
            | "ForegroundStaging"
            | "Shell_InputSwitchTopLevelWindow"
            | "Windows.UI.Core.CoreWindow"
    )
}

fn is_desktop_class(class_name: &str) -> bool {
    matches!(class_name, "Progman" | "WorkerW")
}

/// Pure filter selecting the next Z-order normal application window when forwarding a Back
/// command while the companion HUD is completely closed.
pub fn is_forward_back_target_window(
    is_self_process: bool,
    visible: bool,
    minimized: bool,
    cloaked: bool,
    style: u32,
    ex_style: u32,
    has_owner: bool,
    class_name: &str,
    rect: RectI,
) -> bool {
    const WS_DISABLED_BIT: u32 = 0x0800_0000;
    const WS_EX_TOPMOST_BIT: u32 = 0x0000_0008;
    const WS_EX_TRANSPARENT_BIT: u32 = 0x0000_0020;
    const WS_EX_TOOLWINDOW_BIT: u32 = 0x0000_0080;
    const WS_EX_APPWINDOW_BIT: u32 = 0x0004_0000;
    const WS_EX_LAYERED_BIT: u32 = 0x0008_0000;
    const WS_EX_NOREDIRECTIONBITMAP_BIT: u32 = 0x0020_0000;
    const WS_EX_NOACTIVATE_BIT: u32 = 0x0800_0000;

    if is_self_process || !visible || minimized || cloaked {
        return false;
    }
    if (style & WS_DISABLED_BIT) != 0 {
        return false;
    }
    if is_transient_shell_class(class_name) || is_desktop_class(class_name) {
        return false;
    }
    if rect.width() < 40 || rect.height() < 40 {
        return false;
    }
    let tool_or_overlay =
        (ex_style & (WS_EX_TOOLWINDOW_BIT | WS_EX_TRANSPARENT_BIT | WS_EX_NOACTIVATE_BIT)) != 0;
    if tool_or_overlay {
        return false;
    }
    // Skip topmost transparent/layered desktop overlays while keeping regular non-topmost
    // layered or WinUI3 windows (Chrome, Edge, File Explorer, Windows Terminal, VS Code).
    let topmost_overlay = (ex_style & WS_EX_TOPMOST_BIT) != 0
        && (ex_style & (WS_EX_LAYERED_BIT | WS_EX_NOREDIRECTIONBITMAP_BIT)) != 0;
    if topmost_overlay {
        return false;
    }
    if has_owner && (ex_style & WS_EX_APPWINDOW_BIT) == 0 {
        return false;
    }
    true
}

/// Locate the next eligible Z-order normal application window beneath the companion window.
#[cfg(windows)]
fn find_next_app_window(win: &WebviewWindow) -> Option<(windows::Win32::Foundation::HWND, windows::Win32::Foundation::HWND)> {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindow, GetWindowLongPtrW, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, GWL_STYLE, GW_OWNER,
    };

    struct SearchCtx {
        self_hwnd: isize,
        self_pid: u32,
        found: Option<HWND>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut SearchCtx);
        if hwnd.0 as isize == ctx.self_hwnd {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let is_self_process = pid == ctx.self_pid;
        let visible = IsWindowVisible(hwnd).as_bool();
        let minimized = IsIconic(hwnd).as_bool();
        if is_self_process || !visible || minimized {
            return BOOL(1);
        }

        let mut cloaked_val: u32 = 0;
        let cloaked = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked_val as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked_val != 0;

        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let has_owner = GetWindow(hwnd, GW_OWNER)
            .map(|h| !h.0.is_null())
            .unwrap_or(false);

        let mut cls_buf = [0u16; 128];
        let cls_len = GetClassNameW(hwnd, &mut cls_buf).max(0) as usize;
        let class_name = String::from_utf16_lossy(&cls_buf[..cls_len.min(cls_buf.len())]);

        let mut wr = RECT::default();
        let rect = if GetWindowRect(hwnd, &mut wr).is_ok() {
            RectI {
                left: wr.left,
                top: wr.top,
                right: wr.right,
                bottom: wr.bottom,
            }
        } else {
            RectI {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            }
        };

        if is_forward_back_target_window(
            is_self_process,
            visible,
            minimized,
            cloaked,
            style,
            ex_style,
            has_owner,
            &class_name,
            rect,
        ) {
            ctx.found = Some(hwnd);
            return BOOL(0);
        }
        BOOL(1)
    }

    let raw_self = win.hwnd().ok()?;
    let self_hwnd = HWND(raw_self.0 as *mut core::ffi::c_void);
    let mut ctx = SearchCtx {
        self_hwnd: raw_self.0 as isize,
        self_pid: std::process::id(),
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut SearchCtx as isize));
    }
    ctx.found.map(|target| (self_hwnd, target))
}

/// Transfer OS focus to the next eligible Z-order window (e.g. the user's browser) and post
/// `WM_APPCOMMAND` (`APPCOMMAND_BROWSER_BACKWARD`) when Back is triggered with HUD closed.
#[cfg(windows)]
pub fn forward_back_to_next_window(win: &WebviewWindow, source: &str) -> bool {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, SetForegroundWindow, WM_APPCOMMAND};

    let Some((_self_hwnd, target)) = find_next_app_window(win) else {
        return false;
    };

    const APPCOMMAND_BROWSER_BACKWARD: u32 = 1;
    const FAPPCOMMAND_MOUSE: u32 = 0x8000;
    const FAPPCOMMAND_KEY: u32 = 0x0000;
    let device = if source == "mouse" {
        FAPPCOMMAND_MOUSE
    } else {
        FAPPCOMMAND_KEY
    };
    let appcmd_lparam = LPARAM((((APPCOMMAND_BROWSER_BACKWARD | device) << 16) as u32) as isize);

    unsafe {
        let _ = SetForegroundWindow(target);
        PostMessageW(
            Some(target),
            WM_APPCOMMAND,
            WPARAM(target.0 as usize),
            appcmd_lparam,
        )
        .is_ok()
    }
}

#[cfg(not(windows))]
pub fn forward_back_to_next_window(_win: &WebviewWindow, _source: &str) -> bool {
    false
}

/// Pure DOM `KeyboardEvent.code` / `key` -> `(Win32 VK, extended_flag)` mapper for forwarding
/// unsupported keystrokes to the next Z-order window. Returns `None` for pure modifier keys,
/// dangerous OS/system combos, or unmappable keys.
pub fn map_forward_key_vk(code: &str, key: &str, alt: bool, ctrl: bool, meta: bool) -> Option<(u16, bool)> {
    if meta {
        return None;
    }
    if alt && matches!(code, "F4" | "Tab" | "Escape") {
        return None;
    }
    if ctrl && alt && code == "Delete" {
        return None;
    }
    if matches!(
        code,
        "ShiftLeft"
            | "ShiftRight"
            | "ControlLeft"
            | "ControlRight"
            | "AltLeft"
            | "AltRight"
            | "MetaLeft"
            | "MetaRight"
            | "OSLeft"
            | "OSRight"
            | "CapsLock"
            | "NumLock"
            | "ScrollLock"
            | "PrintScreen"
            | "Pause"
            | "Sleep"
            | "Power"
            | "WakeUp"
    ) {
        return None;
    }

    if let Some(rest) = code.strip_prefix("Key") {
        if rest.len() == 1 {
            let b = rest.as_bytes()[0];
            if b.is_ascii_uppercase() {
                return Some((b as u16, false));
            }
        }
    }
    if let Some(rest) = code.strip_prefix("Digit") {
        if rest.len() == 1 {
            let b = rest.as_bytes()[0];
            if b.is_ascii_digit() {
                return Some((b as u16, false));
            }
        }
    }
    if let Some(rest) = code.strip_prefix("Numpad") {
        if rest.len() == 1 {
            let b = rest.as_bytes()[0];
            if b.is_ascii_digit() {
                return Some((0x60 + (b - b'0') as u16, false));
            }
        }
    }
    if let Some(rest) = code.strip_prefix('F') {
        if let Ok(n) = rest.parse::<u16>() {
            if (1..=24).contains(&n) {
                return Some((0x6F + n, false));
            }
        }
    }

    match code {
        "Space" => Some((0x20, false)),
        "Enter" => Some((0x0D, false)),
        "NumpadEnter" => Some((0x0D, true)),
        "Escape" => Some((0x1B, false)),
        "Backspace" => Some((0x08, false)),
        "Tab" => Some((0x09, false)),
        "Insert" => Some((0x2D, true)),
        "Delete" => Some((0x2E, true)),
        "Home" => Some((0x24, true)),
        "End" => Some((0x23, true)),
        "PageUp" => Some((0x21, true)),
        "PageDown" => Some((0x22, true)),
        "ArrowLeft" => Some((0x25, true)),
        "ArrowUp" => Some((0x26, true)),
        "ArrowRight" => Some((0x27, true)),
        "ArrowDown" => Some((0x28, true)),
        "Minus" => Some((0xBD, false)),
        "Equal" => Some((0xBB, false)),
        "BracketLeft" => Some((0xDB, false)),
        "BracketRight" => Some((0xDD, false)),
        "Backslash" | "IntlBackslash" => Some((0xDC, false)),
        "Semicolon" => Some((0xBA, false)),
        "Quote" => Some((0xDE, false)),
        "Backquote" => Some((0xC0, false)),
        "Comma" => Some((0xBC, false)),
        "Period" => Some((0xBE, false)),
        "Slash" => Some((0xBF, false)),
        "NumpadMultiply" => Some((0x6A, false)),
        "NumpadAdd" => Some((0x6B, false)),
        "NumpadSubtract" => Some((0x6D, false)),
        "NumpadDecimal" => Some((0x6E, false)),
        "NumpadDivide" => Some((0x6F, true)),
        "ContextMenu" => Some((0x5D, true)),
        "BrowserForward" => Some((0xA7, true)),
        "BrowserRefresh" => Some((0xA8, true)),
        "BrowserHome" => Some((0xAC, true)),
        "AudioVolumeMute" => Some((0xAD, true)),
        "AudioVolumeDown" => Some((0xAE, true)),
        "AudioVolumeUp" => Some((0xAF, true)),
        "MediaTrackNext" => Some((0xB0, true)),
        "MediaTrackPrevious" => Some((0xB1, true)),
        "MediaStop" => Some((0xB2, true)),
        "MediaPlayPause" => Some((0xB3, true)),
        "Lang1" | "HangulMode" => Some((0x15, false)),
        "Lang2" | "Hanja" => Some((0x19, false)),
        _ => {
            if key.len() == 1 {
                let b = key.as_bytes()[0].to_ascii_uppercase();
                if b.is_ascii_alphanumeric() {
                    return Some((b as u16, false));
                }
            }
            None
        }
    }
}

#[cfg(windows)]
fn send_key_tap(vk: u16, extended: bool) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, VIRTUAL_KEY,
    };
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 };
    let base_flags = if extended {
        KEYEVENTF_EXTENDEDKEY
    } else {
        Default::default()
    };
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: base_flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: base_flags | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
    ];
    unsafe {
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

/// Transfer OS focus to the next eligible Z-order window and replay an unsupported keystroke
/// via `SendInput` once focus leaves the companion window (loop-safe).
#[cfg(windows)]
pub fn forward_key_to_next_window(
    win: &WebviewWindow,
    code: &str,
    key: &str,
    alt: bool,
    ctrl: bool,
    meta: bool,
) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};

    let Some((vk, extended)) = map_forward_key_vk(code, key, alt, ctrl, meta) else {
        return false;
    };
    let Some((self_hwnd, target)) = find_next_app_window(win) else {
        return false;
    };

    let self_raw = self_hwnd.0 as isize;
    unsafe {
        let _ = SetForegroundWindow(target);
        // Fast-path: when focus leaves our window synchronously, replay immediately so fast
        // multi-key typing stays strictly in FIFO order with zero thread-spawn latency.
        if GetForegroundWindow().0 as isize != self_raw {
            send_key_tap(vk, extended);
            return true;
        }
    }

    std::thread::spawn(move || {
        // Fallback: wait briefly for async focus transfer so SendInput never loops back to self
        let mut left_self = false;
        for _ in 0..8 {
            let fg = unsafe { GetForegroundWindow() };
            if fg.0 as isize != self_raw {
                left_self = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if !left_self {
            return;
        }
        send_key_tap(vk, extended);
    });
    true
}

#[cfg(not(windows))]
pub fn forward_key_to_next_window(
    _win: &WebviewWindow,
    _code: &str,
    _key: &str,
    _alt: bool,
    _ctrl: bool,
    _meta: bool,
) -> bool {
    false
}

/// Pure, OS-independent fullscreen classifier covering borderless video/F11/games,
/// exclusive D3D, presentation mode, multi-monitor isolation, Alt-Tab switcher holds,
/// transparent overlays (Bongo Cat, etc.), and auto-hide taskbar guards.
pub fn evaluate_fullscreen(
    info: &ForegroundWindowInfo,
    mon_rect: RectI,
    quns: NotificationState,
) -> FullscreenEval {
    if info.is_self || is_transient_shell_class(&info.class_name) {
        return FullscreenEval::Ignore;
    }
    if is_desktop_class(&info.class_name) {
        return FullscreenEval::NotFullscreen;
    }
    let strong_quns = matches!(
        quns,
        NotificationState::RunningD3dFullScreen | NotificationState::PresentationMode
    );
    if info.is_overlay && !strong_quns {
        return FullscreenEval::Ignore;
    }
    if !info.visible || info.minimized || info.cloaked || !info.same_monitor {
        return FullscreenEval::NotFullscreen;
    }
    if !info.rect.covers_within(mon_rect, RECT_TOLERANCE_PX) {
        return FullscreenEval::NotFullscreen;
    }

    let exclusive_d3d = quns == NotificationState::RunningD3dFullScreen;
    let borderless_or_unzoomed = !info.has_caption || !info.zoomed;

    // A standard maximized window with Windows auto-hide taskbar keeps both WS_CAPTION and IsZoomed==true
    // even when its bounds approach rcMonitor; require either borderless/non-zoomed style or an explicit
    // D3D/Presentation OS notification state to classify as fullscreen.
    if borderless_or_unzoomed || strong_quns {
        FullscreenEval::Fullscreen {
            exclusive_d3d,
            hwnd: info.hwnd,
        }
    } else {
        FullscreenEval::NotFullscreen
    }
}

/// Asymmetric enter/exit debouncer:
/// - 300ms enter debounce prevents splash-window / transient-popup flickers.
/// - 150ms exit debounce feeds quickly into the frontend's `PEEK_EXIT_CHECK` window.
/// - `Ignore` holds the current state without triggering false exits on taskbar peeks.
pub struct FullscreenDebouncer {
    active: bool,
    exclusive_d3d: bool,
    hwnd: u64,
    pending_enter_since: Option<Instant>,
    pending_exit_since: Option<Instant>,
}

impl FullscreenDebouncer {
    pub fn new() -> Self {
        Self {
            active: false,
            exclusive_d3d: false,
            hwnd: 0,
            pending_enter_since: None,
            pending_exit_since: None,
        }
    }

    pub fn current(&self) -> FullscreenPayload {
        FullscreenPayload {
            active: self.active,
            exclusive_d3d: self.exclusive_d3d,
            hwnd: self.hwnd,
        }
    }

    pub fn reset(&mut self) -> Option<FullscreenPayload> {
        self.pending_enter_since = None;
        self.pending_exit_since = None;
        if self.active || self.exclusive_d3d || self.hwnd != 0 {
            self.active = false;
            self.exclusive_d3d = false;
            self.hwnd = 0;
            Some(self.current())
        } else {
            None
        }
    }

    pub fn update(&mut self, eval: FullscreenEval, now: Instant) -> Option<FullscreenPayload> {
        match eval {
            FullscreenEval::Ignore => {
                // Keep committed state untouched; cancel pending exit so brief taskbar peeks never exit.
                self.pending_exit_since = None;
                None
            }
            FullscreenEval::Fullscreen {
                exclusive_d3d,
                hwnd,
            } => {
                self.pending_exit_since = None;
                if self.active {
                    if self.exclusive_d3d != exclusive_d3d || self.hwnd != hwnd {
                        self.exclusive_d3d = exclusive_d3d;
                        self.hwnd = hwnd;
                        return Some(self.current());
                    }
                    return None;
                }
                let start = *self.pending_enter_since.get_or_insert(now);
                if now.duration_since(start) >= Duration::from_millis(ENTER_DEBOUNCE_MS) {
                    self.active = true;
                    self.exclusive_d3d = exclusive_d3d;
                    self.hwnd = hwnd;
                    self.pending_enter_since = None;
                    return Some(self.current());
                }
                None
            }
            FullscreenEval::NotFullscreen => {
                self.pending_enter_since = None;
                if !self.active {
                    self.pending_exit_since = None;
                    return None;
                }
                let start = *self.pending_exit_since.get_or_insert(now);
                if now.duration_since(start) >= Duration::from_millis(EXIT_DEBOUNCE_MS) {
                    self.active = false;
                    self.exclusive_d3d = false;
                    self.hwnd = 0;
                    self.pending_exit_since = None;
                    return Some(self.current());
                }
                None
            }
        }
    }
}

/// Controller for the single Win32 utility thread handling both fullscreen detection and optional
/// `Ctrl+Alt+H` global hotkey registration.
pub struct FullscreenController {
    auto_hide_enabled: Arc<AtomicBool>,
    hotkey_desired: Arc<AtomicBool>,
    hotkey_registered: Arc<AtomicBool>,
    hotkey_last_error: Arc<Mutex<Option<String>>>,
    latest_payload: Arc<Mutex<FullscreenPayload>>,
    thread_id: Arc<AtomicU32>,
    sync_lock: Arc<Mutex<u64>>,
    sync_cvar: Arc<std::sync::Condvar>,
}

impl FullscreenController {
    pub fn new(auto_hide_enabled: bool, hotkey_desired: bool) -> Arc<Self> {
        Arc::new(Self {
            auto_hide_enabled: Arc::new(AtomicBool::new(auto_hide_enabled)),
            hotkey_desired: Arc::new(AtomicBool::new(hotkey_desired)),
            hotkey_registered: Arc::new(AtomicBool::new(false)),
            hotkey_last_error: Arc::new(Mutex::new(None)),
            latest_payload: Arc::new(Mutex::new(FullscreenPayload {
                active: false,
                exclusive_d3d: false,
                hwnd: 0,
            })),
            thread_id: Arc::new(AtomicU32::new(0)),
            sync_lock: Arc::new(Mutex::new(0)),
            sync_cvar: Arc::new(std::sync::Condvar::new()),
        })
    }

    pub fn latest_payload(&self) -> FullscreenPayload {
        self.latest_payload
            .lock()
            .map(|g| *g)
            .unwrap_or(FullscreenPayload {
                active: false,
                exclusive_d3d: false,
                hwnd: 0,
            })
    }

    pub fn is_hotkey_registered(&self) -> bool {
        self.hotkey_registered.load(Ordering::Acquire)
    }

    pub fn set_auto_hide_enabled(&self, enabled: bool) {
        self.auto_hide_enabled.store(enabled, Ordering::Release);
        self.post_reconfigure();
    }

    /// Synchronously apply desired global hotkey registration on the Win32 message thread
    /// so HUD switches receive immediate success/conflict feedback.
    pub fn set_hotkey_enabled(&self, enabled: bool) -> (bool, Option<String>) {
        self.hotkey_desired.store(enabled, Ordering::Release);
        #[cfg(windows)]
        {
            let before_gen = *self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.post_reconfigure();
            let guard = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = self
                .sync_cvar
                .wait_timeout_while(guard, Duration::from_millis(800), |g| *g == before_gen);
            let reg = self.hotkey_registered.load(Ordering::Acquire);
            let err = self
                .hotkey_last_error
                .lock()
                .ok()
                .and_then(|g| g.clone());
            (reg, err)
        }
        #[cfg(not(windows))]
        {
            let _ = enabled;
            (false, Some("Global hotkey is only supported on Windows".to_string()))
        }
    }

    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};
            let tid = self.thread_id.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    fn post_reconfigure(&self) {
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
            let tid = self.thread_id.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_APP_RECONFIGURE, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    fn mark_reconfigured(&self) {
        let mut g = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
        *g = g.wrapping_add(1);
        self.sync_cvar.notify_all();
    }
}

#[cfg(windows)]
const WM_APP_RECONFIGURE: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 1;
#[cfg(windows)]
const WM_APP_CHECK_NOW: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 2;
#[cfg(windows)]
const HOTKEY_ID_RETREAT: i32 = 0x4147; // "AG"
#[cfg(windows)]
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
unsafe extern "system" fn win_event_foreground_proc(
    _hook: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
    _event: u32,
    _hwnd: windows::Win32::Foundation::HWND,
    _id_object: i32,
    _id_child: i32,
    _event_thread: u32,
    _event_time: u32,
) {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
    let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
    if tid != 0 {
        let _ = PostThreadMessageW(tid, WM_APP_CHECK_NOW, WPARAM(0), LPARAM(0));
    }
}

#[cfg(windows)]
pub fn get_window_and_monitor_rects(win: &WebviewWindow) -> Option<(RectI, RectI, RectI)> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let raw_hwnd = win.hwnd().ok()?;
    let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
    let mut wr = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut wr) }.ok()?;
    let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if hmon.is_invalid() {
        return None;
    }
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !unsafe { GetMonitorInfoW(hmon, &mut mi) }.as_bool() {
        return None;
    }
    Some((
        RectI {
            left: wr.left,
            top: wr.top,
            right: wr.right,
            bottom: wr.bottom,
        },
        RectI {
            left: mi.rcMonitor.left,
            top: mi.rcMonitor.top,
            right: mi.rcMonitor.right,
            bottom: mi.rcMonitor.bottom,
        },
        RectI {
            left: mi.rcWork.left,
            top: mi.rcWork.top,
            right: mi.rcWork.right,
            bottom: mi.rcWork.bottom,
        },
    ))
}

#[cfg(not(windows))]
pub fn get_window_and_monitor_rects(_win: &WebviewWindow) -> Option<(RectI, RectI, RectI)> {
    None
}

/// Move the companion window without stealing OS focus (and preserving topmost z-order over
/// borderless / HTML5 fullscreen video windows).
#[cfg(windows)]
pub fn set_window_pos_noactivate(win: &WebviewWindow, x: i32, y: i32) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOSIZE,
    };
    let raw_hwnd = win.hwnd().map_err(|e| e.to_string())?;
    let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
    unsafe {
        SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )
        .map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
pub fn set_window_pos_noactivate(win: &WebviewWindow, x: i32, y: i32) -> Result<(), String> {
    win.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

/// Move the companion window without stealing OS focus OR reshuffling the topmost Z-order band
/// (avoids unnecessary DWM DirectComposition flicker alongside other transparent overlays on undock).
#[cfg(windows)]
pub fn set_window_pos_noactivate_keep_zorder(
    win: &WebviewWindow,
    x: i32,
    y: i32,
) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER,
    };
    let raw_hwnd = win.hwnd().map_err(|e| e.to_string())?;
    let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )
        .map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
pub fn set_window_pos_noactivate_keep_zorder(
    win: &WebviewWindow,
    x: i32,
    y: i32,
) -> Result<(), String> {
    win.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

/// Ensure topmost ordering without activating/stealing focus (used when waking into PEEK over borderless video).
#[cfg(windows)]
pub fn raise_topmost_noactivate(win: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
    };
    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as *mut core::ffi::c_void);
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn raise_topmost_noactivate(_win: &WebviewWindow) {}

#[cfg(windows)]
fn query_os_fullscreen(win: &WebviewWindow) -> Option<FullscreenEval> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_ACCEPTS_NOTIFICATIONS, QUNS_BUSY,
        QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, IsIconic,
        IsWindowVisible, IsZoomed, GWL_EXSTYLE, GWL_STYLE, WS_CAPTION,
    };

    let raw_self = win.hwnd().ok()?;
    let self_hwnd = HWND(raw_self.0 as *mut core::ffi::c_void);
    let self_mon = unsafe { MonitorFromWindow(self_hwnd, MONITOR_DEFAULTTONEAREST) };
    if self_mon.is_invalid() {
        return None;
    }
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !unsafe { GetMonitorInfoW(self_mon, &mut mi) }.as_bool() {
        return None;
    }
    let mon_rect = RectI {
        left: mi.rcMonitor.left,
        top: mi.rcMonitor.top,
        right: mi.rcMonitor.right,
        bottom: mi.rcMonitor.bottom,
    };

    let fg = unsafe { GetForegroundWindow() };
    if fg.0.is_null() {
        return Some(FullscreenEval::NotFullscreen);
    }

    let is_self = fg.0 == self_hwnd.0;
    let mut cls_buf = [0u16; 128];
    let cls_len = unsafe { GetClassNameW(fg, &mut cls_buf) }.max(0) as usize;
    let class_name = String::from_utf16_lossy(&cls_buf[..cls_len.min(cls_buf.len())]);

    let visible = unsafe { IsWindowVisible(fg) }.as_bool();
    let minimized = unsafe { IsIconic(fg) }.as_bool();
    let zoomed = unsafe { IsZoomed(fg) }.as_bool();
    let style = unsafe { GetWindowLongPtrW(fg, GWL_STYLE) } as u32;
    let ex_style = unsafe { GetWindowLongPtrW(fg, GWL_EXSTYLE) } as u32;
    let has_caption = (style & WS_CAPTION.0) == WS_CAPTION.0;
    let is_overlay = is_transparent_overlay_ex_style(ex_style);

    let mut cloaked_val: u32 = 0;
    let cloaked = unsafe {
        DwmGetWindowAttribute(
            fg,
            DWMWA_CLOAKED,
            &mut cloaked_val as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
    }
    .is_ok()
        && cloaked_val != 0;

    let mut fg_rect_win = RECT::default();
    let got_ext = unsafe {
        DwmGetWindowAttribute(
            fg,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut fg_rect_win as *mut RECT as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if !got_ext {
        let _ = unsafe { GetWindowRect(fg, &mut fg_rect_win) };
    }

    let fg_mon = unsafe { MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST) };
    let same_monitor = fg_mon.0 == self_mon.0;

    let quns = match unsafe { SHQueryUserNotificationState() } {
        Ok(s) if s == QUNS_ACCEPTS_NOTIFICATIONS => NotificationState::AcceptsNotifications,
        Ok(s) if s == QUNS_BUSY => NotificationState::Busy,
        Ok(s) if s == QUNS_RUNNING_D3D_FULL_SCREEN => NotificationState::RunningD3dFullScreen,
        Ok(s) if s == QUNS_PRESENTATION_MODE => NotificationState::PresentationMode,
        _ => NotificationState::Other,
    };

    let info = ForegroundWindowInfo {
        hwnd: fg.0 as usize as u64,
        class_name,
        visible,
        minimized,
        cloaked,
        zoomed,
        has_caption,
        is_overlay,
        rect: RectI {
            left: fg_rect_win.left,
            top: fg_rect_win.top,
            right: fg_rect_win.right,
            bottom: fg_rect_win.bottom,
        },
        same_monitor,
        is_self,
    };
    Some(evaluate_fullscreen(&info, mon_rect, quns))
}

/// Spawn the single Win32 event-driven fullscreen detector + optional `Ctrl+Alt+H` global hotkey thread.
pub fn spawn_fullscreen_and_hotkey_worker(
    app: AppHandle,
    hub: Arc<StateHub>,
    ctrl: Arc<FullscreenController>,
) {
    #[cfg(windows)]
    {
        let _ = std::thread::Builder::new()
            .name("fullscreen-hotkey".to_string())
            .stack_size(512 * 1024)
            .spawn(move || {
                use windows::Win32::System::Threading::GetCurrentThreadId;
                use windows::Win32::UI::Accessibility::{
                    SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK,
                };
                use windows::Win32::UI::Input::KeyboardAndMouse::{
                    RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL,
                    MOD_NOREPEAT,
                };
                use windows::Win32::UI::WindowsAndMessaging::{
                    GetMessageW, KillTimer, PeekMessageW, SetTimer, EVENT_SYSTEM_FOREGROUND, MSG,
                    PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_HOTKEY,
                    WM_TIMER,
                };

                // Force creation of this thread's message queue before publishing thread_id
                let mut init_msg = MSG::default();
                unsafe {
                    let _ = PeekMessageW(&mut init_msg, None, 0, 0, PM_NOREMOVE);
                }
                let tid = unsafe { GetCurrentThreadId() };
                HOOK_THREAD_ID.store(tid, Ordering::Release);
                ctrl.thread_id.store(tid, Ordering::Release);

                let mut debouncer = FullscreenDebouncer::new();
                let mut timer_id: usize = 0;
                let mut current_interval_ms: u32 = 0;
                let mut win_hook: HWINEVENTHOOK = Default::default();

                let sync_win_hook = |hook: &mut HWINEVENTHOOK, want: bool| {
                    if want && hook.is_invalid() {
                        *hook = unsafe {
                            SetWinEventHook(
                                EVENT_SYSTEM_FOREGROUND,
                                EVENT_SYSTEM_FOREGROUND,
                                None,
                                Some(win_event_foreground_proc),
                                0,
                                0,
                                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                            )
                        };
                    } else if !want && !hook.is_invalid() {
                        let _ = unsafe { UnhookWinEvent(*hook) };
                        *hook = Default::default();
                    }
                };

                let apply_hotkey = |want: bool| {
                    let currently = ctrl.hotkey_registered.load(Ordering::Acquire);
                    if want == currently {
                        if !want {
                            if let Ok(mut e) = ctrl.hotkey_last_error.lock() {
                                *e = None;
                            }
                        }
                        return;
                    }
                    if want {
                        let mods = HOT_KEY_MODIFIERS(MOD_CONTROL.0 | MOD_ALT.0 | MOD_NOREPEAT.0);
                        match unsafe { RegisterHotKey(None, HOTKEY_ID_RETREAT, mods, 0x48) } {
                            Ok(_) => {
                                ctrl.hotkey_registered.store(true, Ordering::Release);
                                if let Ok(mut e) = ctrl.hotkey_last_error.lock() {
                                    *e = None;
                                }
                            }
                            Err(err) => {
                                ctrl.hotkey_registered.store(false, Ordering::Release);
                                if let Ok(mut e) = ctrl.hotkey_last_error.lock() {
                                    *e = Some(format!("Ctrl+Alt+H unavailable ({err})"));
                                }
                            }
                        }
                    } else {
                        let _ = unsafe { UnregisterHotKey(None, HOTKEY_ID_RETREAT) };
                        ctrl.hotkey_registered.store(false, Ordering::Release);
                        if let Ok(mut e) = ctrl.hotkey_last_error.lock() {
                            *e = None;
                        }
                    }
                };

                let update_timer = |timer_id: &mut usize, cur_ms: &mut u32, want_ms: u32| {
                    if want_ms == *cur_ms {
                        return;
                    }
                    if *timer_id != 0 {
                        let _ = unsafe { KillTimer(None, *timer_id) };
                        *timer_id = 0;
                    }
                    if want_ms > 0 {
                        *timer_id = unsafe { SetTimer(None, 0, want_ms, None) };
                    }
                    *cur_ms = want_ms;
                };

                let emit_if_changed = |payload: FullscreenPayload| {
                    if let Ok(mut g) = ctrl.latest_payload.lock() {
                        *g = payload;
                    }
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("window:fullscreen", payload);
                    }
                };

                let desired_interval = || -> u32 {
                    if !ctrl.auto_hide_enabled.load(Ordering::Acquire) {
                        return 0;
                    }
                    let sc = hub.current_state_code();
                    if sc == STATE_SLEEPING || sc == STATE_DROWSY {
                        RESTING_POLL_MS
                    } else {
                        ACTIVE_POLL_MS
                    }
                };

                // Apply initial config
                apply_hotkey(ctrl.hotkey_desired.load(Ordering::Acquire));
                sync_win_hook(&mut win_hook, ctrl.auto_hide_enabled.load(Ordering::Acquire));
                update_timer(&mut timer_id, &mut current_interval_ms, desired_interval());
                ctrl.mark_reconfigured();

                let mut msg = MSG::default();
                while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
                    match msg.message {
                        WM_HOTKEY => {
                            if msg.wParam.0 as i32 == HOTKEY_ID_RETREAT {
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.emit(
                                        "tray:command",
                                        serde_json::json!({ "type": "toggle_retreat" }),
                                    );
                                }
                            }
                        }
                        WM_APP_RECONFIGURE => {
                            apply_hotkey(ctrl.hotkey_desired.load(Ordering::Acquire));
                            let auto_on = ctrl.auto_hide_enabled.load(Ordering::Acquire);
                            sync_win_hook(&mut win_hook, auto_on);
                            if !auto_on {
                                if let Some(cleared) = debouncer.reset() {
                                    emit_if_changed(cleared);
                                }
                            }
                            update_timer(&mut timer_id, &mut current_interval_ms, desired_interval());
                            ctrl.mark_reconfigured();
                        }
                        WM_APP_CHECK_NOW | WM_TIMER => {
                            if ctrl.auto_hide_enabled.load(Ordering::Acquire) {
                                // Run immediate probe; if a debounce timer is in flight, tick at 150ms
                                // until settled so enter (300ms) & exit (150ms) resolve crisply!
                                if let Some(win) = app.get_webview_window("main") {
                                    if let Some(eval) = query_os_fullscreen(&win) {
                                        if let Some(payload) = debouncer.update(eval, Instant::now())
                                        {
                                            emit_if_changed(payload);
                                        }
                                    }
                                }
                                let pending = debouncer.pending_enter_since.is_some()
                                    || debouncer.pending_exit_since.is_some();
                                let next_ms = if pending { 150 } else { desired_interval() };
                                update_timer(&mut timer_id, &mut current_interval_ms, next_ms);
                            } else {
                                update_timer(&mut timer_id, &mut current_interval_ms, 0);
                            }
                        }
                        _ => {}
                    }
                }

                if timer_id != 0 {
                    let _ = unsafe { KillTimer(None, timer_id) };
                }
                if !win_hook.is_invalid() {
                    let _ = unsafe { UnhookWinEvent(win_hook) };
                    win_hook = Default::default();
                }
                let _ = win_hook;
                apply_hotkey(false);
                HOOK_THREAD_ID.store(0, Ordering::Release);
                ctrl.thread_id.store(0, Ordering::Release);
            });
    }
    #[cfg(not(windows))]
    {
        let _ = (app, hub, ctrl);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon_1080p() -> RectI {
        RectI {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        }
    }

    fn base_fg() -> ForegroundWindowInfo {
        ForegroundWindowInfo {
            hwnd: 0x1001,
            class_name: "Chrome_WidgetWin_1".to_string(),
            visible: true,
            minimized: false,
            cloaked: false,
            zoomed: false,
            has_caption: false,
            is_overlay: false,
            rect: mon_1080p(),
            same_monitor: true,
            is_self: false,
        }
    }

    #[test]
    fn retreat_edge_splits_monitor_in_half() {
        let mon = mon_1080p();
        // Window on left half (center 500 < 960)
        let left_win = RectI { left: 290, top: 400, right: 710, bottom: 940 };
        assert_eq!(choose_retreat_edge(left_win, mon), "left");

        // Window on right half (center 1686 >= 960)
        let right_win = RectI { left: 1476, top: 484, right: 1896, bottom: 1024 };
        assert_eq!(choose_retreat_edge(right_win, mon), "right");

        // Multi-monitor negative coordinates (secondary monitor left of primary: -1920..0)
        let sec_mon = RectI { left: -1920, top: 0, right: 0, bottom: 1080 };
        let sec_left = RectI { left: -1800, top: 300, right: -1380, bottom: 840 };
        let sec_right = RectI { left: -450, top: 300, right: -30, bottom: 840 };
        assert_eq!(choose_retreat_edge(sec_left, sec_mon), "left");
        assert_eq!(choose_retreat_edge(sec_right, sec_mon), "right");
    }

    #[test]
    fn docked_position_flushes_to_border_and_clamps_y() {
        let mon = mon_1080p();
        let work = RectI { left: 0, top: 0, right: 1920, bottom: 1040 };
        let win = RectI { left: 1476, top: 484, right: 1896, bottom: 1024 };
        assert_eq!(compute_docked_position(win, mon, work, "right"), (1500, 484));
        assert_eq!(compute_docked_position(win, mon, work, "left"), (0, 484));

        // Window slightly below work area clamps cleanly inside work area
        let low_win = RectI { left: 1476, top: 600, right: 1896, bottom: 1140 };
        assert_eq!(compute_docked_position(low_win, mon, work, "right"), (1500, 500));
        // During fullscreen, clamping to full monitor keeps bottom aligned
        assert_eq!(compute_docked_position(low_win, mon, mon, "right"), (1500, 540));
    }

    #[test]
    fn classifies_youtube_f11_and_borderless_games_as_fullscreen() {
        let fg = base_fg();
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::Fullscreen {
                exclusive_d3d: false,
                hwnd: 0x1001
            }
        );
    }

    #[test]
    fn rejects_maximized_window_even_with_auto_hide_taskbar() {
        // Auto-hide taskbar can leave a maximized window covering rcMonitor within 1-2px,
        // but a normal maximized window retains WS_CAPTION + IsZoomed == true.
        let mut fg = base_fg();
        fg.has_caption = true;
        fg.zoomed = true;
        fg.rect = RectI { left: 0, top: 0, right: 1920, bottom: 1078 };
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::NotFullscreen
        );
        // Even if Windows briefly flags QUNS_BUSY on a standard maximized window, stay NotFullscreen
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::Busy),
            FullscreenEval::NotFullscreen
        );
    }

    #[test]
    fn detects_exclusive_d3d_and_presentation_mode() {
        let mut fg = base_fg();
        fg.has_caption = true;
        fg.zoomed = true;
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::RunningD3dFullScreen),
            FullscreenEval::Fullscreen {
                exclusive_d3d: true,
                hwnd: 0x1001
            }
        );
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::PresentationMode),
            FullscreenEval::Fullscreen {
                exclusive_d3d: false,
                hwnd: 0x1001
            }
        );
    }

    #[test]
    fn isolates_monitors_and_ignores_taskbar_and_self_and_cloaked() {
        let mut fg = base_fg();
        fg.same_monitor = false;
        assert_eq!(
            evaluate_fullscreen(&fg, mon_1080p(), NotificationState::Busy),
            FullscreenEval::NotFullscreen
        );

        let mut taskbar = base_fg();
        taskbar.class_name = "Shell_TrayWnd".to_string();
        assert_eq!(
            evaluate_fullscreen(&taskbar, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::Ignore
        );

        let mut self_win = base_fg();
        self_win.is_self = true;
        assert_eq!(
            evaluate_fullscreen(&self_win, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::Ignore
        );

        let mut desktop = base_fg();
        desktop.class_name = "Progman".to_string();
        assert_eq!(
            evaluate_fullscreen(&desktop, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::NotFullscreen
        );

        let mut cloaked = base_fg();
        cloaked.cloaked = true;
        assert_eq!(
            evaluate_fullscreen(&cloaked, mon_1080p(), NotificationState::Busy),
            FullscreenEval::NotFullscreen
        );
    }

    #[test]
    fn ignores_alt_tab_task_switcher_and_transparent_overlays_like_bongo_cat() {
        for cls in [
            "XamlExplorerHostIslandWindow",
            "MultitaskingViewFrame",
            "TaskSwitcherWnd",
            "Windows.UI.Core.CoreWindow",
        ] {
            let mut switcher = base_fg();
            switcher.class_name = cls.to_string();
            assert_eq!(
                evaluate_fullscreen(&switcher, mon_1080p(), NotificationState::AcceptsNotifications),
                FullscreenEval::Ignore
            );
        }

        // Bongo Cat / transparent desktop overlays use WS_EX_LAYERED, WS_EX_TOOLWINDOW,
        // WS_EX_TRANSPARENT, or WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOPMOST.
        assert!(is_transparent_overlay_ex_style(0x0008_0000)); // WS_EX_LAYERED
        assert!(is_transparent_overlay_ex_style(0x0000_0080)); // WS_EX_TOOLWINDOW
        assert!(is_transparent_overlay_ex_style(0x0000_0020)); // WS_EX_TRANSPARENT
        assert!(is_transparent_overlay_ex_style(0x0020_0008)); // NOREDIRECTIONBITMAP | TOPMOST
        assert!(!is_transparent_overlay_ex_style(0x0000_0100)); // normal window

        let mut overlay = base_fg();
        overlay.class_name = "UnityWndClass".to_string();
        overlay.is_overlay = true;
        assert_eq!(
            evaluate_fullscreen(&overlay, mon_1080p(), NotificationState::AcceptsNotifications),
            FullscreenEval::Ignore
        );

        // Holding Alt-Tab for 2+ seconds while in fullscreen must NOT exit fullscreen
        let mut d = FullscreenDebouncer::new();
        let t0 = Instant::now();
        let fs = FullscreenEval::Fullscreen {
            exclusive_d3d: false,
            hwnd: 77,
        };
        assert!(d.update(fs, t0).is_none());
        assert!(d.update(fs, t0 + Duration::from_millis(320)).is_some());
        assert!(d.update(FullscreenEval::Ignore, t0 + Duration::from_millis(1200)).is_none());
        assert!(d.update(FullscreenEval::Ignore, t0 + Duration::from_millis(2600)).is_none());
        assert!(d.current().active);
    }

    #[test]
    fn debouncer_enforces_asymmetric_enter_exit_and_ignores_taskbar_peek() {
        let mut d = FullscreenDebouncer::new();
        let t0 = Instant::now();
        let fs = FullscreenEval::Fullscreen {
            exclusive_d3d: false,
            hwnd: 42,
        };

        // Brief 200ms splash must NOT trigger fullscreen
        assert!(d.update(fs, t0).is_none());
        assert!(d.update(fs, t0 + Duration::from_millis(200)).is_none());
        assert!(d.update(FullscreenEval::NotFullscreen, t0 + Duration::from_millis(220)).is_none());
        assert!(!d.current().active);

        // Continuous >= 300ms enters fullscreen
        let t1 = t0 + Duration::from_millis(300);
        assert!(d.update(fs, t1).is_none());
        let entered = d.update(fs, t1 + Duration::from_millis(310)).expect("should enter");
        assert!(entered.active);
        assert_eq!(entered.hwnd, 42);

        // Brief taskbar peek (Ignore) must preserve fullscreen
        assert!(d.update(FullscreenEval::Ignore, t1 + Duration::from_millis(400)).is_none());
        assert!(d.current().active);

        // Switching directly to another fullscreen window updates HWND immediately
        let fs2 = FullscreenEval::Fullscreen {
            exclusive_d3d: true,
            hwnd: 99,
        };
        let switched = d.update(fs2, t1 + Duration::from_millis(500)).expect("should update hwnd");
        assert!(switched.active);
        assert!(switched.exclusive_d3d);
        assert_eq!(switched.hwnd, 99);

        // Exit debounce fires after >= 150ms
        let t2 = t1 + Duration::from_millis(600);
        assert!(d.update(FullscreenEval::NotFullscreen, t2).is_none());
        assert!(d.update(FullscreenEval::NotFullscreen, t2 + Duration::from_millis(100)).is_none());
        let exited = d
            .update(FullscreenEval::NotFullscreen, t2 + Duration::from_millis(160))
            .expect("should exit");
        assert!(!exited.active);
        assert_eq!(exited.hwnd, 0);
    }

    #[test]
    fn forward_back_target_filter_picks_browsers_and_skips_overlays_and_shell() {
        let normal_rect = RectI {
            left: 100,
            top: 80,
            right: 1400,
            bottom: 920,
        };
        let tiny_rect = RectI {
            left: 0,
            top: 0,
            right: 1,
            bottom: 1,
        };

        // Regular browser / WinUI3 Explorer / non-topmost layered Electron apps pass
        assert!(is_forward_back_target_window(
            false, true, false, false, 0, 0x0000_0100, false, "Chrome_WidgetWin_1", normal_rect
        ));
        assert!(is_forward_back_target_window(
            false, true, false, false, 0, 0x0020_0000, false, "CabinetWClass", normal_rect
        ));
        assert!(is_forward_back_target_window(
            false, true, false, false, 0, 0x0008_0000, false, "Chrome_WidgetWin_1", normal_rect
        ));

        // Self process, shell, desktop, minimized, cloaked, tiny helper, overlays, owned popups skipped
        assert!(!is_forward_back_target_window(
            true, true, false, false, 0, 0, false, "Chrome_WidgetWin_1", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0, false, "Shell_TrayWnd", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0, false, "Progman", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, true, false, 0, 0, false, "Chrome_WidgetWin_1", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, true, 0, 0, false, "Chrome_WidgetWin_1", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0, false, "Chrome_WidgetWin_0", tiny_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0x0000_0080, false, "ToolTip", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0x0020_0008, false, "UnityWndClass", normal_rect
        ));
        assert!(!is_forward_back_target_window(
            false, true, false, false, 0, 0, true, "Chrome_WidgetWin_1", normal_rect
        ));
        // Owned window explicitly marked WS_EX_APPWINDOW still qualifies
        assert!(is_forward_back_target_window(
            false, true, false, false, 0, 0x0004_0000, true, "Chrome_WidgetWin_1", normal_rect
        ));
    }

    #[test]
    fn map_forward_key_vk_handles_standard_extended_and_blocks_modifiers_or_os_combos() {
        assert_eq!(map_forward_key_vk("KeyC", "c", false, true, false), Some((0x43, false)));
        assert_eq!(map_forward_key_vk("KeyR", "Process", false, false, false), Some((0x52, false)));
        assert_eq!(map_forward_key_vk("Space", " ", false, false, false), Some((0x20, false)));
        assert_eq!(map_forward_key_vk("Escape", "Escape", false, false, false), Some((0x1B, false)));
        assert_eq!(map_forward_key_vk("ArrowRight", "ArrowRight", false, false, false), Some((0x27, true)));
        assert_eq!(map_forward_key_vk("F5", "F5", false, false, false), Some((0x74, false)));
        assert_eq!(map_forward_key_vk("Lang1", "HangulMode", false, false, false), Some((0x15, false)));

        // Pure modifier keys and OS/destructive shortcuts must never be forwarded
        assert_eq!(map_forward_key_vk("ControlLeft", "Control", false, true, false), None);
        assert_eq!(map_forward_key_vk("ShiftLeft", "Shift", false, false, false), None);
        assert_eq!(map_forward_key_vk("AltLeft", "Alt", true, false, false), None);
        assert_eq!(map_forward_key_vk("F4", "F4", true, false, false), None);
        assert_eq!(map_forward_key_vk("Tab", "Tab", true, false, false), None);
        assert_eq!(map_forward_key_vk("KeyD", "d", false, false, true), None);
        assert_eq!(map_forward_key_vk("Delete", "Delete", true, true, false), None);
    }
}
