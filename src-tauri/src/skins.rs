use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const VALID_LAYERS: &[&str] = &[
    "tail_back",
    "wing_left",
    "wing_right",
    "legs_base",
    "pelvis_base",
    "leg_left",
    "leg_right",
    "torso_base",
    "arm_left",
    "arm_right",
    "neck_collar",
    "dorsal_fin",
    "horns",
    "mouth_inner",
    "jaw_lower",
    "eye_sclera_l",
    "eye_sclera_r",
    "eye_iris_l",
    "eye_iris_r",
    "eyelid_l",
    "eyelid_r",
    "head_base",
    "brow_l",
    "brow_r",
];

fn parse_internal_stem(stem: &str) -> Option<&str> {
    let base = stem.strip_suffix("_internal")?;
    if VALID_LAYERS.contains(&base) {
        Some(base)
    } else {
        None
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ExternalSkin {
    pub id: String,
    pub label: String,
    /// Target character ID (defaults to `"mecha_shark"` for 100% backward compatibility)
    pub character: String,
    /// Map of layer_id -> URL (`skin://<id>/<layer>.png?v=<ts>` for Tauri IPC or `http://...` for HTTP)
    pub layers: BTreeMap<String, String>,
    /// Optional map of layer_id -> internal anatomy URL (`<layer>_internal.(webp|png)`)
    #[serde(default, rename = "internalLayers")]
    pub internal_layers: BTreeMap<String, String>,
}

pub fn user_skins_dir() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Some(PathBuf::from(appdata).join("AgentCompanion").join("skins"));
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".agent-companion").join("skins"))
}

pub fn portable_skins_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("skins")))
}

pub fn candidate_skin_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(p) = portable_skins_dir() {
        roots.push(p);
    }
    if let Some(u) = user_skins_dir() {
        if !roots.iter().any(|r| r == &u) {
            roots.push(u);
        }
    }
    roots
}

pub fn ensure_user_skins_dir() -> Result<PathBuf, String> {
    let dir = user_skins_dir().ok_or_else(|| "Could not determine skins directory".to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create skins dir: {e}"))?;
    Ok(dir)
}

fn active_marker_path() -> Option<PathBuf> {
    user_skins_dir().map(|d| d.join(".active"))
}

pub fn read_active_skin() -> Option<String> {
    let p = active_marker_path()?;
    let raw = fs::read_to_string(p).ok()?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || !is_safe_segment(&trimmed) {
        None
    } else {
        Some(trimmed)
    }
}

pub fn write_active_skin(skin_id: &str) {
    let Some(p) = active_marker_path() else {
        return;
    };
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let clean = skin_id.trim().to_ascii_lowercase();
    if clean.is_empty() || clean == "standard" {
        let _ = fs::remove_file(p);
    } else if is_safe_segment(&clean) {
        let _ = fs::write(p, format!("{clean}\n"));
    }
}

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn mtime_tag(meta: &fs::Metadata) -> String {
    let (secs, nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    format!("{secs}_{nanos}_{}", meta.len())
}

fn format_layer_url(prefix: &str, id: &str, stem: &str, ext: &str, ver: &str) -> String {
    if prefix == "skin://" {
        format!("skin://{id}/{stem}.{ext}?v={ver}")
    } else {
        format!("{prefix}/api/skins/{id}/{stem}.{ext}?v={ver}")
    }
}

fn normalized_skin_ext(path: &Path) -> Option<&'static str> {
    let ext = path.extension().and_then(|e| e.to_str())?;
    if ext.eq_ignore_ascii_case("webp") {
        Some("webp")
    } else if ext.eq_ignore_ascii_case("png") {
        Some("png")
    } else {
        None
    }
}

fn scan_skin_folder(id: &str, folder: &Path, url_prefix: &str) -> Option<ExternalSkin> {
    let mut layers = BTreeMap::new();
    let mut internal_layers = BTreeMap::new();
    let entries = fs::read_dir(folder).ok()?;
    let mut found_files: Vec<(PathBuf, fs::Metadata, &'static str)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let path = entry.path();
        let Some(ext) = normalized_skin_ext(&path) else {
            continue;
        };
        found_files.push((path, meta, ext));
    }
    // Sort deterministically so `.webp` takes precedence if both `.webp` and `.png` exist for one layer
    found_files.sort_by(|a, b| a.0.cmp(&b.0));
    for (path, meta, ext) in found_files {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if VALID_LAYERS.contains(&stem) {
            let ver = mtime_tag(&meta);
            let url = format_layer_url(url_prefix, id, stem, ext, &ver);
            if ext == "webp" || !layers.contains_key(stem) {
                layers.insert(stem.to_string(), url);
            }
        } else if let Some(base_layer) = parse_internal_stem(stem) {
            let ver = mtime_tag(&meta);
            let url = format_layer_url(url_prefix, id, stem, ext, &ver);
            if ext == "webp" || !internal_layers.contains_key(base_layer) {
                internal_layers.insert(base_layer.to_string(), url);
            }
        }
    }
    if layers.is_empty() && internal_layers.is_empty() {
        return None;
    }

    let mut label = id.to_string();
    let mut character = "mecha_shark".to_string();
    let meta_path = folder.join("skin.json");
    if let Ok(raw) = fs::read_to_string(&meta_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(l) = val.get("label").and_then(|v| v.as_str()) {
                let t: String = l.trim().chars().filter(|c| !c.is_control()).take(40).collect();
                if !t.is_empty() {
                    label = t;
                }
            }
            if let Some(c) = val.get("character").and_then(|v| v.as_str()) {
                let c_clean = c.trim().to_ascii_lowercase();
                if is_safe_segment(&c_clean) {
                    character = c_clean;
                }
            }
        }
    }

    Some(ExternalSkin {
        id: id.to_string(),
        label,
        character,
        layers,
        internal_layers,
    })
}

/// Discover all installed external skins across `<exe_dir>/skins/` and `%APPDATA%/AgentCompanion/skins/`.
/// Pass `url_prefix = "skin://"` for Tauri binary IPC loading, or `"http://127.0.0.1:8765"` for HTTP clients.
pub fn discover_skins(url_prefix: &str) -> Vec<ExternalSkin> {
    let mut map: BTreeMap<String, ExternalSkin> = BTreeMap::new();

    for root in candidate_skin_roots() {
        let Ok(canon_root) = fs::canonicalize(&root) else {
            continue;
        };
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut folders = Vec::new();
        let mut files = Vec::new();
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let path = entry.path();
            if let Ok(canon) = fs::canonicalize(&path) {
                if !canon.starts_with(&canon_root) {
                    continue;
                }
            } else {
                continue;
            }
            if meta.is_dir() {
                folders.push(path);
            } else if meta.is_file() {
                files.push((path, meta));
            }
        }
        folders.sort();
        // Sort single-file skins so `.webp` precedes `.png` for the same stem (matching folder skin precedence)
        files.sort_by(|a, b| {
            let ext_a = normalized_skin_ext(&a.0).unwrap_or("");
            let ext_b = normalized_skin_ext(&b.0).unwrap_or("");
            let rank_a = if ext_a == "webp" { 0u8 } else { 1u8 };
            let rank_b = if ext_b == "webp" { 0u8 } else { 1u8 };
            a.0.file_stem()
                .cmp(&b.0.file_stem())
                .then(rank_a.cmp(&rank_b))
                .then(a.0.cmp(&b.0))
        });

        // Pass 1: Folder skins always take deterministic precedence over single-file skins (matches resolve_skin_png)
        for path in folders {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let id = name.to_ascii_lowercase();
            if !is_safe_segment(&id) || id == "standard" {
                continue;
            }
            if let Some(skin) = scan_skin_folder(&id, &path, url_prefix) {
                map.entry(id).or_insert(skin);
            }
        }
        // Pass 2: Single-file shorthand skins (`<id>.webp` or `<id>.png`)
        for (path, meta) in files {
            let Some(ext) = normalized_skin_ext(&path) else {
                continue;
            };
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let id = stem.to_ascii_lowercase();
            if !is_safe_segment(&id) || id == "standard" {
                continue;
            }
            let ver = mtime_tag(&meta);
            let mut layers = BTreeMap::new();
            layers.insert(
                "torso_base".to_string(),
                format_layer_url(url_prefix, &id, "torso_base", ext, &ver),
            );
            map.entry(id.clone()).or_insert(ExternalSkin {
                id,
                label: stem.to_string(),
                character: "mecha_shark".to_string(),
                layers,
                internal_layers: BTreeMap::new(),
            });
        }
    }

    map.into_values().collect()
}

/// Build a deterministic fingerprint string from an already-discovered skin list and active marker.
pub fn fingerprint_from_skins(list: &[ExternalSkin], active: Option<&str>) -> String {
    let mut out = String::new();
    if let Some(act) = active {
        out.push_str("active=");
        out.push_str(act);
        out.push(';');
    }
    for s in list {
        out.push_str(&s.id);
        out.push(':');
        out.push_str(&s.character);
        out.push(':');
        out.push_str(&s.label);
        for (k, v) in &s.layers {
            out.push(',');
            out.push_str(k);
            out.push('=');
            out.push_str(v);
        }
        for (k, v) in &s.internal_layers {
            out.push_str(",int:");
            out.push_str(k);
            out.push('=');
            out.push_str(v);
        }
        out.push('|');
    }
    out
}

/// Discover skins, active marker, and fingerprint in a single filesystem pass.
pub fn discover_skins_with_fingerprint(url_prefix: &str) -> (Vec<ExternalSkin>, Option<String>, String) {
    let list = discover_skins(url_prefix);
    let active = read_active_skin();
    let fp = fingerprint_from_skins(&list, active.as_deref());
    (list, active, fp)
}

/// Lightweight fingerprint of installed skins + file mtimes + `.active` marker for auto-reload watching.
pub fn skins_fingerprint() -> String {
    let (_, _, fp) = discover_skins_with_fingerprint("skin://");
    fp
}

/// Resolve a requested `(skin_id, layer_name)` safely to an on-disk PNG or WebP path.
pub fn resolve_skin_png(skin_id: &str, filename: &str) -> Option<PathBuf> {
    let id = skin_id.to_ascii_lowercase();
    if !is_safe_segment(&id) {
        return None;
    }
    let clean_name = filename.split('?').next().unwrap_or(filename);
    let (layer_stem, ext) = if let Some(s) = clean_name.strip_suffix(".webp") {
        (s, "webp")
    } else if let Some(s) = clean_name.strip_suffix(".png") {
        (s, "png")
    } else {
        return None;
    };
    if !VALID_LAYERS.contains(&layer_stem) && parse_internal_stem(layer_stem).is_none() {
        return None;
    }

    for root in candidate_skin_roots() {
        let Ok(canon_root) = fs::canonicalize(&root) else {
            continue;
        };
        // 1. Folder form: skins/<id>/<layer>.(png|webp)
        let folder_cand = root.join(&id).join(format!("{layer_stem}.{ext}"));
        if folder_cand.is_file() {
            if let Ok(canon_cand) = fs::canonicalize(&folder_cand) {
                if canon_cand.starts_with(&canon_root) {
                    return Some(canon_cand);
                }
            }
        }
        // 2. Single-file shorthand for torso_base: skins/<id>.(png|webp)
        if layer_stem == "torso_base" {
            let file_cand = root.join(format!("{id}.{ext}"));
            if file_cand.is_file() {
                if let Ok(canon_cand) = fs::canonicalize(&file_cand) {
                    if canon_cand.starts_with(&canon_root) {
                        return Some(canon_cand);
                    }
                }
            }
        }
    }
    None
}

/// Event-driven background skins watcher using OS-native directory change notifications
/// (`FindFirstChangeNotificationW` on Windows, 0% CPU while idle).
/// Rearms `FindNextChangeNotification` immediately on `WAIT_OBJECT_0` and drains events until
/// a 180ms quiet window elapses so multi-file skin installs never miss notifications or tear.
pub fn spawn_skins_watcher<F>(
    last_skins_fp: std::sync::Arc<std::sync::Mutex<String>>,
    on_change: F,
) where
    F: Fn(Vec<ExternalSkin>, Option<String>) + Send + 'static,
{
    let _ = std::thread::Builder::new()
        .name("skins-watcher".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            let initial = skins_fingerprint();
            if let Ok(mut fp) = last_skins_fp.lock() {
                *fp = initial;
            }

            let check_and_refresh = || {
                let (found, active, fp) = discover_skins_with_fingerprint("skin://");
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
                    on_change(found, active);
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
                    for root in candidate_skin_roots() {
                        if !root.is_dir() {
                            continue;
                        }
                        let wide = HSTRING::from(root.as_os_str());
                        if let Ok(h) = unsafe { FindFirstChangeNotificationW(&wide, true, filter) }
                        {
                            if !h.is_invalid() {
                                watch_handles.push(h);
                            }
                        }
                    }

                    if watch_handles.is_empty() {
                        std::thread::sleep(std::time::Duration::from_secs(5));
                        check_and_refresh();
                        continue;
                    }

                    loop {
                        let wait =
                            unsafe { WaitForMultipleObjects(&watch_handles, false, 15_000) };
                        let idx = wait.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
                        if idx < watch_handles.len() {
                            // Rearm immediately BEFORE waiting for the 180ms quiet window so rapid
                            // multi-file skin copies are coalesced without missing trailing writes.
                            let mut broken =
                                unsafe { FindNextChangeNotification(watch_handles[idx]) }.is_err();
                            while !broken {
                                let quiet =
                                    unsafe { WaitForMultipleObjects(&watch_handles, false, 180) };
                                let q_idx = quiet.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
                                if q_idx < watch_handles.len() {
                                    if unsafe { FindNextChangeNotification(watch_handles[q_idx]) }
                                        .is_err()
                                    {
                                        broken = true;
                                    }
                                } else {
                                    break;
                                }
                            }
                            check_and_refresh();
                            if broken {
                                break;
                            }
                        } else if wait == WAIT_TIMEOUT {
                            let cur_dirs = candidate_skin_roots()
                                .into_iter()
                                .filter(|p| p.is_dir())
                                .count();
                            if cur_dirs != watch_handles.len() {
                                check_and_refresh();
                                break;
                            }
                        } else if wait == WAIT_FAILED || idx >= watch_handles.len() {
                            std::thread::sleep(std::time::Duration::from_secs(1));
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
                    std::thread::sleep(std::time::Duration::from_millis(2000));
                    check_and_refresh();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_internal_layer_stems() {
        assert_eq!(parse_internal_stem("torso_base_internal"), Some("torso_base"));
        assert_eq!(parse_internal_stem("legs_base_internal"), Some("legs_base"));
        assert_eq!(parse_internal_stem("pelvis_base_internal"), Some("pelvis_base"));
        assert_eq!(parse_internal_stem("leg_left_internal"), Some("leg_left"));
        assert_eq!(parse_internal_stem("leg_right_internal"), Some("leg_right"));
        assert_eq!(parse_internal_stem("tail_back_internal"), Some("tail_back"));
        assert_eq!(parse_internal_stem("torso_base"), None);
        assert_eq!(parse_internal_stem("unknown_layer_internal"), None);
        assert_eq!(parse_internal_stem("../torso_base_internal"), None);
    }
}
