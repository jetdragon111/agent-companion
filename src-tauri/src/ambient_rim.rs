use crate::bridge::{StateHub, STATE_DROWSY, STATE_SLEEPING};
use crate::WakeSignal;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const SAMPLE_W: i32 = 16;
const SAMPLE_H: i32 = 16;
const STRIP_THICKNESS_PX: i32 = 128;
const SAMPLE_INTERVAL_MS: u64 = 330; // ~3 Hz active
const STATIC_BACKOFF_INTERVAL_MS: u64 = 1000; // ~1 Hz when surrounding desktop color is static
const RESTING_INTERVAL_MS: u64 = 1500; // ~0.67 Hz when drowsy or sleeping
const STATIC_STREAK_THRESHOLD: u32 = 8; // ~2.6s static before backing off
const EMA_ALPHA: f32 = 0.24;
const EMIT_DELTA_THRESHOLD: f32 = 0.008;

#[derive(Clone, Copy, Debug, Serialize)]
pub struct AmbientRimPayload {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub strength: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RectPx {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct StripSet {
    items: [RectPx; 2],
    len: usize,
}

impl StripSet {
    fn new() -> Self {
        Self {
            items: [RectPx { x: 0, y: 0, w: 0, h: 0 }; 2],
            len: 0,
        }
    }
    fn push(&mut self, r: RectPx) {
        if self.len < 2 {
            self.items[self.len] = r;
            self.len += 1;
        }
    }
    fn as_slice(&self) -> &[RectPx] {
        &self.items[..self.len]
    }
    fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// Compute up to 2 screen strips immediately outside the widget's bounding rect (left/right & top/bottom)
/// clamped to the virtual desktop bounds so the sampler reads surrounding desktop colors without self-feedback.
fn compute_sample_strips(
    win_x: i32,
    win_y: i32,
    win_w: i32,
    win_h: i32,
    v_x: i32,
    v_y: i32,
    v_w: i32,
    v_h: i32,
) -> StripSet {
    let mut strips = StripSet::new();
    let v_right = v_x.saturating_add(v_w);
    let v_bottom = v_y.saturating_add(v_h);

    let clamp_rect = |x0: i32, y0: i32, x1: i32, y1: i32| -> Option<RectPx> {
        let cx0 = x0.clamp(v_x, v_right);
        let cy0 = y0.clamp(v_y, v_bottom);
        let cx1 = x1.clamp(v_x, v_right);
        let cy1 = y1.clamp(v_y, v_bottom);
        let cw = cx1 - cx0;
        let ch = cy1 - cy0;
        if cw >= 8 && ch >= 8 {
            Some(RectPx { x: cx0, y: cy0, w: cw, h: ch })
        } else {
            None
        }
    };

    // Prefer left edge strip (widget usually sits bottom-right); fall back to right edge strip.
    if let Some(left) = clamp_rect(win_x - STRIP_THICKNESS_PX - 8, win_y, win_x - 8, win_y + win_h) {
        strips.push(left);
    } else if let Some(right) = clamp_rect(
        win_x + win_w + 8,
        win_y,
        win_x + win_w + STRIP_THICKNESS_PX + 8,
        win_y + win_h,
    ) {
        strips.push(right);
    }

    // Prefer top edge strip; fall back to bottom edge strip.
    if let Some(top) = clamp_rect(win_x, win_y - STRIP_THICKNESS_PX - 8, win_x + win_w, win_y - 8) {
        strips.push(top);
    } else if let Some(bottom) = clamp_rect(
        win_x,
        win_y + win_h + 8,
        win_x + win_w,
        win_y + win_h + STRIP_THICKNESS_PX + 8,
    ) {
        strips.push(bottom);
    }

    if strips.is_empty() {
        if let Some(fb) = clamp_rect(v_x, v_y, v_x + STRIP_THICKNESS_PX, v_bottom) {
            strips.push(fb);
        }
    }
    strips
}

#[derive(Default)]
struct RimAccum {
    sum_r: f32,
    sum_g: f32,
    sum_b: f32,
    sum_w: f32,
    sum_lum: f32,
    pixel_count: usize,
}

impl RimAccum {
    fn push_bgra(&mut self, bgra: &[u8]) {
        const INV255: f32 = 1.0 / 255.0;
        for chunk in bgra.chunks_exact(4) {
            let b = chunk[0] as f32 * INV255;
            let g = chunk[1] as f32 * INV255;
            let r = chunk[2] as f32 * INV255;
            let max_c = r.max(g).max(b);
            let min_c = r.min(g).min(b);
            let chroma = max_c - min_c;
            let lum = 0.299 * r + 0.587 * g + 0.114 * b;
            // Favor colorful pixels strongly over achromatic white/gray backgrounds
            let w = 0.18 + chroma * 3.2 + (1.0 - (lum - 0.5).abs() * 2.0).max(0.0) * 0.25;
            self.sum_r += r * w;
            self.sum_g += g * w;
            self.sum_b += b * w;
            self.sum_w += w;
            self.sum_lum += lum;
            self.pixel_count += 1;
        }
    }

    fn finalize(&self) -> Option<[f32; 4]> {
        if self.pixel_count == 0 || self.sum_w <= 1e-6 {
            return None;
        }

        let mut r = self.sum_r / self.sum_w;
        let mut g = self.sum_g / self.sum_w;
        let mut b = self.sum_b / self.sum_w;
        let avg_lum = self.sum_lum / self.pixel_count as f32;

        let max_c = r.max(g).max(b);
        let min_c = r.min(g).min(b);
        let chroma = max_c - min_c;
        let color_factor = smoothstep(0.05, 0.28, chroma);

        // Gently boost chroma on colored scenes, while keeping white/gray backgrounds from blowing out
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        let sat_boost = 1.0 + color_factor * 0.42;
        r = (lum + (r - lum) * sat_boost).clamp(0.0, 1.0);
        g = (lum + (g - lum) * sat_boost).clamp(0.0, 1.0);
        b = (lum + (b - lum) * sat_boost).clamp(0.0, 1.0);

        // Normalize overly bright neutral white down to a soft steel-tint, and lift pure black to calm studio slate
        let dark_slate = [0.44f32, 0.53f32, 0.66f32];
        let bright_neutral = [0.68f32, 0.74f32, 0.82f32];
        let neutral_col = [
            dark_slate[0] + (bright_neutral[0] - dark_slate[0]) * avg_lum,
            dark_slate[1] + (bright_neutral[1] - dark_slate[1]) * avg_lum,
            dark_slate[2] + (bright_neutral[2] - dark_slate[2]) * avg_lum,
        ];

        r = neutral_col[0] + (r - neutral_col[0]) * color_factor;
        g = neutral_col[1] + (g - neutral_col[1]) * color_factor;
        b = neutral_col[2] + (b - neutral_col[2]) * color_factor;

        // Suppress strength on pure white pages (~0.12) while keeping dark (~0.26) & vivid (~0.95) natural
        let white_suppress = 1.0 - smoothstep(0.72, 0.94, avg_lum) * (1.0 - color_factor) * 0.55;
        let base_strength = 0.24 * white_suppress;
        let strength = (base_strength + color_factor * 0.76).clamp(0.10, 1.0);

        Some([r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0), strength])
    }
}

/// Extract soft chroma-weighted ambient rim color + strength (0..1) from a BGRA buffer.
#[cfg(test)]
fn extract_ambient_rim(bgra: &[u8]) -> Option<[f32; 4]> {
    let mut acc = RimAccum::default();
    acc.push_bgra(bgra);
    acc.finalize()
}

fn ema_blend4(prev: [f32; 4], target: [f32; 4], alpha: f32) -> [f32; 4] {
    let a = alpha.clamp(0.0, 1.0);
    [
        prev[0] + (target[0] - prev[0]) * a,
        prev[1] + (target[1] - prev[1]) * a,
        prev[2] + (target[2] - prev[2]) * a,
        prev[3] + (target[3] - prev[3]) * a,
    ]
}

#[cfg(windows)]
struct Win32RimCapture {
    mem_dc: windows::Win32::Graphics::Gdi::HDC,
    dib: windows::Win32::Graphics::Gdi::HBITMAP,
    old_obj: windows::Win32::Graphics::Gdi::HGDIOBJ,
    bits_ptr: *const u8,
    byte_len: usize,
}

#[cfg(windows)]
impl Win32RimCapture {
    fn new() -> Option<Self> {
        use std::ffi::c_void;
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
            SelectObject, SetStretchBltMode, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, COLORONCOLOR,
            DIB_RGB_COLORS,
        };

        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return None;
            }
            let mem_dc = CreateCompatibleDC(Some(screen_dc));
            let _ = ReleaseDC(None, screen_dc);
            if mem_dc.is_invalid() {
                return None;
            }
            // COLORONCOLOR is ~3-5x faster than HALFTONE for 16x16 ambient color averaging
            let _ = SetStretchBltMode(mem_dc, COLORONCOLOR);

            // Single 16x32 DIB holds both strips side-by-side vertically so 1 GdiFlush() covers all strips
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: SAMPLE_W,
                    biHeight: -(SAMPLE_H * 2), // top-down DIB for up to 2 strips
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [Default::default()],
            };

            let mut bits: *mut c_void = std::ptr::null_mut();
            let Ok(dib) = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            else {
                let _ = DeleteDC(mem_dc);
                return None;
            };
            if dib.is_invalid() || bits.is_null() {
                if !dib.is_invalid() {
                    let _ = DeleteObject(dib.into());
                }
                let _ = DeleteDC(mem_dc);
                return None;
            }
            let old_obj = SelectObject(mem_dc, dib.into());
            Some(Self {
                mem_dc,
                dib,
                old_obj,
                bits_ptr: bits as *const u8,
                byte_len: (SAMPLE_W * SAMPLE_H * 4) as usize,
            })
        }
    }

    fn sample_strips(&self, strips: &[RectPx]) -> Option<[f32; 4]> {
        use windows::Win32::Graphics::Gdi::{GdiFlush, GetDC, ReleaseDC, StretchBlt, SRCCOPY};

        if strips.is_empty() {
            return None;
        }
        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return None;
            }
            let mut blitted = 0usize;
            for r in strips.iter().take(2) {
                let ok = StretchBlt(
                    self.mem_dc,
                    0,
                    (blitted as i32) * SAMPLE_H,
                    SAMPLE_W,
                    SAMPLE_H,
                    Some(screen_dc),
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    SRCCOPY,
                )
                .as_bool();
                if ok {
                    blitted += 1;
                }
            }
            let _ = ReleaseDC(None, screen_dc);
            if blitted == 0 {
                return None;
            }
            let _ = GdiFlush();
            let mut acc = RimAccum::default();
            let slice = std::slice::from_raw_parts(self.bits_ptr, self.byte_len * blitted);
            acc.push_bgra(slice);
            acc.finalize()
        }
    }
}

#[cfg(windows)]
impl Drop for Win32RimCapture {
    fn drop(&mut self) {
        use windows::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, SelectObject};
        unsafe {
            let _ = SelectObject(self.mem_dc, self.old_obj);
            let _ = DeleteObject(self.dib.into());
            let _ = DeleteDC(self.mem_dc);
        }
    }
}

#[cfg(windows)]
fn virtual_screen_bounds() -> (i32, i32, i32, i32) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        )
    }
}

pub fn spawn_ambient_rim_sampler(
    app: AppHandle,
    hub: Arc<StateHub>,
    enabled: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    wake: Arc<WakeSignal>,
    latest_rgba: Arc<Mutex<[f32; 4]>>,
) {
    #[cfg(not(windows))]
    {
        let _ = (app, hub, enabled, window_visible, wake, latest_rgba);
        return;
    }

    #[cfg(windows)]
    let _ = std::thread::Builder::new()
        .name("ambient-rim".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            let Some(capture) = Win32RimCapture::new() else {
                return;
            };
            let mut smoothed = [0.48f32, 0.58f32, 0.72f32, 0.24f32];
            let mut last_emitted = [-1.0f32; 4];
            let mut initialized = false;
            let mut static_streak: u32 = 0;
            let mut last_capture_at: Option<std::time::Instant> = None;

            loop {
                if !enabled.load(Ordering::Acquire) || !window_visible.load(Ordering::Acquire) {
                    static_streak = 0;
                    wake.wait_while_dormant(|| {
                        !enabled.load(Ordering::Acquire) || !window_visible.load(Ordering::Acquire)
                    });
                    continue;
                }

                // Enforce minimum capture cooldown (150ms) so window drags never trigger 30 Hz GDI storms
                if let Some(prev_at) = last_capture_at {
                    let elapsed_ms = prev_at.elapsed().as_millis() as u64;
                    if elapsed_ms < 150 {
                        std::thread::sleep(Duration::from_millis(150 - elapsed_ms));
                        if !enabled.load(Ordering::Acquire) || !window_visible.load(Ordering::Acquire) {
                            continue;
                        }
                    }
                }
                last_capture_at = Some(std::time::Instant::now());

                let mut changed = false;
                if let Some(win) = app.get_webview_window("main") {
                    if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
                        if size.width > 0 && size.height > 0 {
                            let (vx, vy, vw, vh) = virtual_screen_bounds();
                            let strips = compute_sample_strips(
                                pos.x,
                                pos.y,
                                size.width as i32,
                                size.height as i32,
                                vx,
                                vy,
                                vw,
                                vh,
                            );
                            if let Some(raw) = capture.sample_strips(strips.as_slice()) {
                                smoothed = if initialized {
                                    ema_blend4(smoothed, raw, EMA_ALPHA)
                                } else {
                                    initialized = true;
                                    raw
                                };
                                if let Ok(mut g) = latest_rgba.lock() {
                                    *g = smoothed;
                                }
                                let diff = (smoothed[0] - last_emitted[0]).abs()
                                    + (smoothed[1] - last_emitted[1]).abs()
                                    + (smoothed[2] - last_emitted[2]).abs()
                                    + (smoothed[3] - last_emitted[3]).abs();
                                if diff >= EMIT_DELTA_THRESHOLD {
                                    changed = true;
                                    last_emitted = smoothed;
                                    let _ = win.emit(
                                        "ambient:rim",
                                        AmbientRimPayload {
                                            r: smoothed[0],
                                            g: smoothed[1],
                                            b: smoothed[2],
                                            strength: smoothed[3],
                                        },
                                    );
                                }
                            }
                        }
                    }
                }

                if changed {
                    static_streak = 0;
                } else {
                    static_streak = static_streak.saturating_add(1);
                }

                let st_code = hub.current_state_code();
                let sleep_ms = if st_code == STATE_SLEEPING || st_code == STATE_DROWSY {
                    RESTING_INTERVAL_MS
                } else if static_streak >= STATIC_STREAK_THRESHOLD {
                    STATIC_BACKOFF_INTERVAL_MS
                } else {
                    SAMPLE_INTERVAL_MS
                };
                wake.sleep_interruptible(Duration::from_millis(sleep_ms));
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_strips_stay_outside_widget_and_inside_virtual_screen() {
        let strips = compute_sample_strips(1500, 540, 420, 540, 0, 0, 1920, 1080);
        let s = strips.as_slice();
        assert_eq!(s.len(), 2);
        assert!(s[0].x >= 0 && s[0].x + s[0].w <= 1500);
        assert!(s[1].y >= 0 && s[1].y + s[1].h <= 540);
    }

    #[test]
    fn sample_strips_fall_back_to_right_and_bottom_at_top_left_corner() {
        let strips = compute_sample_strips(0, 0, 420, 540, 0, 0, 1920, 1080);
        let s = strips.as_slice();
        assert_eq!(s.len(), 2);
        assert!(s[0].x >= 420);
        assert!(s[1].y >= 540);
    }

    #[test]
    fn extract_ambient_rim_attenuates_pure_white_and_keeps_vivid_hue() {
        let mut white_buf = Vec::with_capacity(16 * 16 * 4);
        let mut orange_buf = Vec::with_capacity(16 * 16 * 4);
        for _ in 0..(16 * 16) {
            white_buf.extend_from_slice(&[255u8, 255u8, 255u8, 255u8]);
            orange_buf.extend_from_slice(&[30u8, 140u8, 240u8, 255u8]);
        }
        let white = extract_ambient_rim(&white_buf).expect("white");
        let orange = extract_ambient_rim(&orange_buf).expect("orange");
        assert!(white[3] < 0.20, "pure white should be strongly attenuated: {white:?}");
        assert!(orange[3] > 0.80, "vivid color should stay expressive: {orange:?}");
        assert!(orange[0] > orange[1] && orange[1] > orange[2], "expected warm orange hue: {orange:?}");
    }

    #[test]
    fn ema_blend_moves_monotonically_toward_target() {
        let start = [0.2, 0.2, 0.2, 0.2];
        let target = [0.8, 0.4, 0.1, 1.0];
        let step1 = ema_blend4(start, target, 0.25);
        assert!((step1[0] - 0.35).abs() < 1e-5);
        assert!((step1[3] - 0.40).abs() < 1e-5);
    }
}
