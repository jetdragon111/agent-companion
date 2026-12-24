use serde::Serialize;

pub const RELEASES_LATEST_URL: &str =
    "https://github.com/jetdragon111/agent-companion/releases/latest";
const ALLOWED_URL_PREFIX: &str = "https://github.com/jetdragon111/agent-companion/releases";
const API_HOST: &str = "api.github.com";
const API_PATH: &str = "/repos/jetdragon111/agent-companion/releases/latest";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    /// "available" | "up_to_date" | "error"
    pub status: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: String,
}

pub fn current_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

pub fn parse_semver(raw: &str) -> Option<(u32, u32, u32)> {
    let clean = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = clean.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    let patch_raw = parts.next().unwrap_or("0");
    let patch_num = patch_raw.split(['-', '+']).next().unwrap_or("0");
    let patch: u32 = patch_num.parse().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

pub fn sanitize_release_url(candidate: Option<&str>) -> String {
    if let Some(raw) = candidate {
        let trimmed = raw.trim();
        if trimmed.starts_with(ALLOWED_URL_PREFIX)
            && trimmed.len() <= 240
            && !trimmed.chars().any(|c| c.is_control() || c == '"' || c == ' ')
        {
            return trimmed.to_string();
        }
    }
    RELEASES_LATEST_URL.to_string()
}

#[cfg(windows)]
fn fetch_latest_release_json() -> Result<String, String> {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
        WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
        WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
        WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    struct WinHttpHandle(*mut c_void);
    impl Drop for WinHttpHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let ua = to_wide(&format!("Agent-Companion/{}", current_app_version()));
    let host = to_wide(API_HOST);
    let method = to_wide("GET");
    let path = to_wide(API_PATH);
    let headers = to_wide(
        "Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n",
    );

    unsafe {
        let h_session = WinHttpOpen(
            PCWSTR(ua.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if h_session.is_null() {
            return Err("WinHttpOpen failed".to_string());
        }
        let session = WinHttpHandle(h_session);
        let _ = WinHttpSetTimeouts(session.0, 4000, 4000, 4000, 5000);

        let h_connect = WinHttpConnect(session.0, PCWSTR(host.as_ptr()), 443, 0);
        if h_connect.is_null() {
            return Err("WinHttpConnect failed".to_string());
        }
        let connect = WinHttpHandle(h_connect);

        let h_request = WinHttpOpenRequest(
            connect.0,
            PCWSTR(method.as_ptr()),
            PCWSTR(path.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE,
        );
        if h_request.is_null() {
            return Err("WinHttpOpenRequest failed".to_string());
        }
        let request = WinHttpHandle(h_request);

        WinHttpSendRequest(
            request.0,
            Some(&headers[..headers.len() - 1]),
            None,
            0,
            0,
            0,
        )
        .map_err(|e| format!("WinHttpSendRequest failed: {e}"))?;

        WinHttpReceiveResponse(request.0, std::ptr::null_mut())
            .map_err(|e| format!("WinHttpReceiveResponse failed: {e}"))?;

        let mut status_code: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_len,
            std::ptr::null_mut(),
        )
        .map_err(|e| format!("WinHttpQueryHeaders failed: {e}"))?;

        if status_code != 200 {
            return Err(format!("GitHub API returned HTTP {status_code}"));
        }

        const MAX_BYTES: usize = 128 * 1024;
        let mut body = Vec::new();
        loop {
            let mut avail: u32 = 0;
            WinHttpQueryDataAvailable(request.0, &mut avail)
                .map_err(|e| format!("WinHttpQueryDataAvailable failed: {e}"))?;
            if avail == 0 {
                break;
            }
            let chunk_size = (avail as usize).min(16 * 1024);
            if body.len() + chunk_size > MAX_BYTES {
                return Err("Response exceeded maximum allowed size".to_string());
            }
            let mut buf = vec![0u8; chunk_size];
            let mut read: u32 = 0;
            WinHttpReadData(
                request.0,
                buf.as_mut_ptr() as *mut c_void,
                chunk_size as u32,
                &mut read,
            )
            .map_err(|e| format!("WinHttpReadData failed: {e}"))?;
            if read == 0 {
                break;
            }
            body.extend_from_slice(&buf[..read as usize]);
        }

        String::from_utf8(body).map_err(|e| format!("Invalid UTF-8 response: {e}"))
    }
}

#[cfg(not(windows))]
fn fetch_latest_release_json() -> Result<String, String> {
    Err("Update check is only supported on Windows".to_string())
}

pub fn check_latest_release() -> UpdateCheckResult {
    let current = current_app_version();
    let fallback_err = || UpdateCheckResult {
        status: "error".to_string(),
        current_version: current.clone(),
        latest_version: None,
        release_url: RELEASES_LATEST_URL.to_string(),
    };

    let Ok(raw) = fetch_latest_release_json() else {
        return fallback_err();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return fallback_err();
    };
    let Some(tag_raw) = val.get("tag_name").and_then(|v| v.as_str()) else {
        return fallback_err();
    };
    let tag_clean = tag_raw.trim();
    if parse_semver(tag_clean).is_none() {
        return fallback_err();
    }
    let normalized_tag = if tag_clean.starts_with(['v', 'V']) {
        format!("v{}", tag_clean.trim_start_matches(['v', 'V']))
    } else {
        format!("v{tag_clean}")
    };
    let release_url = sanitize_release_url(val.get("html_url").and_then(|v| v.as_str()));

    if is_newer_version(&current, &normalized_tag) {
        UpdateCheckResult {
            status: "available".to_string(),
            current_version: current,
            latest_version: Some(normalized_tag),
            release_url,
        }
    } else {
        UpdateCheckResult {
            status: "up_to_date".to_string(),
            current_version: current,
            latest_version: Some(normalized_tag),
            release_url,
        }
    }
}

#[cfg(windows)]
pub fn open_release_url(url: Option<&str>) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let safe_url = sanitize_release_url(url);
    let wide: Vec<u16> = safe_url.encode_utf16().chain(std::iter::once(0)).collect();
    let res = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) <= 32 {
        return Err(format!("Failed to open browser (code {})", res.0 as isize));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn open_release_url(_url: Option<&str>) -> Result<(), String> {
    Err("Opening browser is only supported on Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_multi_digit_parts() {
        assert!(is_newer_version("1.4.1", "v1.4.2"));
        assert!(is_newer_version("1.4.2", "v1.4.10"));
        assert!(is_newer_version("1.4.2", "v1.5.0"));
        assert!(is_newer_version("1.4.2", "v2.0.0"));
        assert!(!is_newer_version("1.4.2", "v1.4.2"));
        assert!(!is_newer_version("1.4.2", "v1.4.1"));
        assert!(!is_newer_version("1.4.2", "not-a-version"));
    }

    #[test]
    fn sanitize_release_url_restricts_to_repo_releases() {
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com/jetdragon111/agent-companion/releases/tag/v1.4.3"
            )),
            "https://github.com/jetdragon111/agent-companion/releases/tag/v1.4.3"
        );
        assert_eq!(
            sanitize_release_url(Some("https://evil.example/payload.exe")),
            RELEASES_LATEST_URL
        );
        assert_eq!(
            sanitize_release_url(Some("file:///C:/Windows/System32/calc.exe")),
            RELEASES_LATEST_URL
        );
    }
}
