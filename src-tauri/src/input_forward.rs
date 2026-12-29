use crate::fullscreen::{is_desktop_class, is_transient_shell_class, RectI};
use tauri::WebviewWindow;

/// Pure filter selecting the next Z-order normal application window when forwarding a Back
/// command or unsupported keystroke while the companion HUD is completely closed.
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
fn find_next_app_window(
    win: &WebviewWindow,
) -> Option<(
    windows::Win32::Foundation::HWND,
    windows::Win32::Foundation::HWND,
)> {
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
pub fn map_forward_key_vk(
    code: &str,
    key: &str,
    alt: bool,
    ctrl: bool,
    meta: bool,
) -> Option<(u16, bool)> {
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
fn modifiers_still_held(want_ctrl: bool, want_alt: bool) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_MENU};
    unsafe {
        if want_ctrl && (GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) == 0 {
            return false;
        }
        if want_alt && (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000) == 0 {
            return false;
        }
    }
    true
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

#[cfg(windows)]
struct PendingForwardKey {
    self_raw: isize,
    vk: u16,
    extended: bool,
    want_ctrl: bool,
    want_alt: bool,
}

#[cfg(windows)]
fn key_forward_sender() -> &'static std::sync::mpsc::Sender<PendingForwardKey> {
    use std::sync::OnceLock;
    use std::time::Duration;
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    static TX: OnceLock<std::sync::mpsc::Sender<PendingForwardKey>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<PendingForwardKey>();
        let _ = std::thread::Builder::new()
            .name("key-forward-fifo".to_string())
            .stack_size(256 * 1024)
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let mut left_self = false;
                    for _ in 0..8 {
                        let fg = unsafe { GetForegroundWindow() };
                        if fg.0 as isize != job.self_raw {
                            left_self = true;
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    if !left_self {
                        continue;
                    }
                    // Guard against replaying bare 'c' if Ctrl/Alt was released during focus transfer
                    if !modifiers_still_held(job.want_ctrl, job.want_alt) {
                        continue;
                    }
                    send_key_tap(job.vk, job.extended);
                }
            });
        tx
    })
}

/// Transfer OS focus to the next eligible Z-order window and replay an unsupported keystroke
/// via `SendInput` once focus leaves the companion window (FIFO-ordered, modifier-safe, loop-safe).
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
        if GetForegroundWindow().0 as isize != self_raw {
            if modifiers_still_held(ctrl, alt) {
                send_key_tap(vk, extended);
                return true;
            }
            return false;
        }
    }

    let _ = key_forward_sender().send(PendingForwardKey {
        self_raw,
        vk,
        extended,
        want_ctrl: ctrl,
        want_alt: alt,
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
