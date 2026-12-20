use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const SAMPLE_W: i32 = 16;
const SAMPLE_H: i32 = 16;
const STRIP_THICKNESS_PX: i32 = 96;
const SAMPLE_INTERVAL_MS: u64 = 330; // ~3 Hz
const IDLE_SLEEP_MS: u64 = 500;
const EMA_ALPHA: f32 = 0.28;
const EMIT_DELTA_THRESHOLD: f32 = 0.008;

#[derive(Clone, Copy, Debug, Serialize)]
pub struct AmbientRimPayload {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub lum: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RectPx {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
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
) -> Vec<RectPx> {
    let mut strips = Vec::with_capacity(2);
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

    // Ultimate fallback if window fills entire screen: sample left-side interior band.
    if strips.is_empty() {
        if let Some(fb) = clamp_rect(v_x, v_y, v_x + STRIP_THICKNESS_PX, v_bottom) {
            strips.push(fb);
        }
    }
    strips
}

/// Extract chroma-enhanced ambient RGB (0..1) from a BGRA pixel buffer so colorful screens
/// cast crisp tinted rim highlights while dark/neutral screens remain subtle and non-muddy.
fn extract_ambient_rgb(bgra: &[u8]) -> Option<[f32; 3]> {
    let pixel_count = bgra.len() / 4;
    if pixel_count == 0 {
        return None;
    }

    let mut sum_r = 0.0f64;
    let mut sum_g = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_w = 0.0f64;

    for chunk in bgra.chunks_exact(4) {
        let b = chunk[0] as f64 / 255.0;
        let g = chunk[1] as f64 / 255.0;
        let r = chunk[2] as f64 / 255.0;
        let max_c = r.max(g).max(b);
        let min_c = r.min(g).min(b);
        let chroma = max_c - min_c;
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        // Weight vibrant / lit screen pixels slightly higher than pure black letterboxing
        let w = 0.35 + chroma * 1.85 + lum * 0.45;
        sum_r += r * w;
        sum_g += g * w;
        sum_b += b * w;
        sum_w += w;
    }

    if sum_w <= 1e-6 {
        return None;
    }

    let mut r = (sum_r / sum_w) as f32;
    let mut g = (sum_g / sum_w) as f32;
    let mut b = (sum_b / sum_w) as f32;

    // Gentle saturation boost (+30%) + dark-floor lift so rim light reads cleanly on dark IDEs
    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
    r = (lum + (r - lum) * 1.30).clamp(0.0, 1.0);
    g = (lum + (g - lum) * 1.30).clamp(0.0, 1.0);
    b = (lum + (b - lum) * 1.30).clamp(0.0, 1.0);

    let peak = r.max(g).max(b);
    if peak > 0.02 && peak < 0.42 {
        let lift = (0.42 / peak).min(2.2);
        r = (r * lift).clamp(0.0, 1.0);
        g = (g * lift).clamp(0.0, 1.0);
        b = (b * lift).clamp(0.0, 1.0);
    }

    Some([r, g, b])
}

fn ema_blend(prev: [f32; 3], target: [f32; 3], alpha: f32) -> [f32; 3] {
    let a = alpha.clamp(0.0, 1.0);
    [
        prev[0] + (target[0] - prev[0]) * a,
        prev[1] + (target[1] - prev[1]) * a,
        prev[2] + (target[2] - prev[2]) * a,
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
            CreateCompatibleDC, CreateDIBSection, DeleteDC, GetDC, ReleaseDC, SelectObject,
            SetStretchBltMode, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, COLORONCOLOR, DIB_RGB_COLORS,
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
            let _ = SetStretchBltMode(mem_dc, COLORONCOLOR);

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: SAMPLE_W,
                    biHeight: -SAMPLE_H, // top-down DIB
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

    fn sample_strips(&self, strips: &[RectPx]) -> Option<[f32; 3]> {
        use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC, StretchBlt, SRCCOPY};

        if strips.is_empty() {
            return None;
        }
        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return None;
            }
            let mut accum = [0.0f32; 3];
            let mut count = 0u32;
            for r in strips {
                let ok = StretchBlt(
                    self.mem_dc,
                    0,
                    0,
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
                    let slice = std::slice::from_raw_parts(self.bits_ptr, self.byte_len);
                    if let Some(rgb) = extract_ambient_rgb(slice) {
                        accum[0] += rgb[0];
                        accum[1] += rgb[1];
                        accum[2] += rgb[2];
                        count += 1;
                    }
                }
            }
            let _ = ReleaseDC(None, screen_dc);
            if count == 0 {
                return None;
            }
            let inv = 1.0 / count as f32;
            Some([accum[0] * inv, accum[1] * inv, accum[2] * inv])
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
    enabled: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    latest_rgb: Arc<Mutex<[f32; 3]>>,
) {
    #[cfg(not(windows))]
    {
        let _ = (app, enabled, window_visible, latest_rgb);
        return;
    }

    #[cfg(windows)]
    std::thread::spawn(move || {
        let Some(capture) = Win32RimCapture::new() else {
            return;
        };
        let mut smoothed = [0.65f32, 0.78f32, 0.92f32];
        let mut last_emitted = [-1.0f32; 3];
        let mut initialized = false;

        loop {
            if !enabled.load(Ordering::Relaxed) || !window_visible.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(IDLE_SLEEP_MS));
                continue;
            }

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
                        if let Some(raw_rgb) = capture.sample_strips(&strips) {
                            smoothed = if initialized {
                                ema_blend(smoothed, raw_rgb, EMA_ALPHA)
                            } else {
                                initialized = true;
                                raw_rgb
                            };
                            if let Ok(mut g) = latest_rgb.lock() {
                                *g = smoothed;
                            }
                            let diff = (smoothed[0] - last_emitted[0]).abs()
                                + (smoothed[1] - last_emitted[1]).abs()
                                + (smoothed[2] - last_emitted[2]).abs();
                            if diff >= EMIT_DELTA_THRESHOLD {
                                last_emitted = smoothed;
                                let lum = 0.299 * smoothed[0]
                                    + 0.587 * smoothed[1]
                                    + 0.114 * smoothed[2];
                                let _ = win.emit(
                                    "ambient:rim",
                                    AmbientRimPayload {
                                        r: smoothed[0],
                                        g: smoothed[1],
                                        b: smoothed[2],
                                        lum,
                                    },
                                );
                            }
                        }
                    }
                }
            }

            std::thread::sleep(Duration::from_millis(SAMPLE_INTERVAL_MS));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_strips_stay_outside_widget_and_inside_virtual_screen() {
        // Widget at bottom-right of 1920x1080 monitor
        let strips = compute_sample_strips(1500, 540, 420, 540, 0, 0, 1920, 1080);
        assert_eq!(strips.len(), 2);
        // Left strip ends strictly left of widget x=1500
        assert!(strips[0].x >= 0 && strips[0].x + strips[0].w <= 1500);
        // Top strip ends strictly above widget y=540
        assert!(strips[1].y >= 0 && strips[1].y + strips[1].h <= 540);
    }

    #[test]
    fn sample_strips_fall_back_to_right_and_bottom_at_top_left_corner() {
        let strips = compute_sample_strips(0, 0, 420, 540, 0, 0, 1920, 1080);
        assert_eq!(strips.len(), 2);
        assert!(strips[0].x >= 420);
        assert!(strips[1].y >= 540);
    }

    #[test]
    fn extract_ambient_rgb_preserves_dominant_hue_within_unit_range() {
        // Warm orange-amber BGRA buffer
        let mut buf = Vec::with_capacity(16 * 16 * 4);
        for _ in 0..(16 * 16) {
            buf.extend_from_slice(&[30u8, 140u8, 240u8, 255u8]);
        }
        let rgb = extract_ambient_rgb(&buf).expect("non-empty buffer");
        assert!(rgb[0] > rgb[1] && rgb[1] > rgb[2], "expected warm orange hue: {rgb:?}");
        for c in rgb {
            assert!((0.0..=1.0).contains(&c), "channel out of [0,1]: {c}");
        }
    }

    #[test]
    fn ema_blend_moves_monotonically_toward_target() {
        let start = [0.2, 0.2, 0.2];
        let target = [0.8, 0.4, 0.1];
        let step1 = ema_blend(start, target, 0.25);
        assert!((step1[0] - 0.35).abs() < 1e-5);
        assert!((step1[1] - 0.25).abs() < 1e-5);
        assert!((step1[2] - 0.175).abs() < 1e-5);
    }
}
