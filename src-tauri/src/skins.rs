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

#[derive(Debug, Clone, Serialize)]
pub struct ExternalSkin {
    pub id: String,
    pub label: String,
    /// Target character ID (defaults to `"mecha_shark"` for 100% backward compatibility)
    pub character: String,
    /// Map of layer_id -> URL (`skin://<id>/<layer>.png?v=<ts>` for Tauri IPC or `http://...` for HTTP)
    pub layers: BTreeMap<String, String>,
}

pub fn user_skins_dir() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Some(PathBuf::from(appdata).join("AgentCompanion").join("skins"));
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".agent-companion").join("skins"))
}

pub fn legacy_user_skins_dir() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Some(PathBuf::from(appdata).join("MechaSharkCompanion").join("skins"));
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".mecha-shark-companion").join("skins"))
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
    if let Some(l) = legacy_user_skins_dir() {
        if !roots.iter().any(|r| r == &l) {
            roots.push(l);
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

fn legacy_active_marker_path() -> Option<PathBuf> {
    legacy_user_skins_dir().map(|d| d.join(".active"))
}

pub fn read_active_skin() -> Option<String> {
    for p in [active_marker_path(), legacy_active_marker_path()]
        .into_iter()
        .flatten()
    {
        if let Ok(raw) = fs::read_to_string(p) {
            let trimmed = raw.trim().to_ascii_lowercase();
            if !trimmed.is_empty() && is_safe_segment(&trimmed) {
                return Some(trimmed);
            }
        }
    }
    None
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
        if let Some(lp) = legacy_active_marker_path() {
            let _ = fs::remove_file(lp);
        }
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

fn mtime_tag(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn format_layer_url(prefix: &str, id: &str, stem: &str, ver: u64) -> String {
    if prefix == "skin://" {
        format!("skin://{id}/{stem}.png?v={ver}")
    } else {
        format!("{prefix}/api/skins/{id}/{stem}.png?v={ver}")
    }
}

fn scan_skin_folder(id: &str, folder: &Path, url_prefix: &str) -> Option<ExternalSkin> {
    let mut layers = BTreeMap::new();
    let entries = fs::read_dir(folder).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !ext.eq_ignore_ascii_case("png") {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if VALID_LAYERS.contains(&stem) {
            let ver = mtime_tag(&path);
            layers.insert(
                stem.to_string(),
                format_layer_url(url_prefix, id, stem, ver),
            );
        }
    }
    if layers.is_empty() {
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
    })
}

/// Discover all installed external skins across `<exe_dir>/skins/`, `%APPDATA%/AgentCompanion/skins/`,
/// and legacy `%APPDATA%/MechaSharkCompanion/skins/`.
/// Pass `url_prefix = "skin://"` for Tauri binary IPC loading, or `"http://127.0.0.1:8765"` for HTTP clients.
pub fn discover_skins(url_prefix: &str) -> Vec<ExternalSkin> {
    let mut map: BTreeMap<String, ExternalSkin> = BTreeMap::new();

    for root in candidate_skin_roots() {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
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
            } else if path.is_file() {
                let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
                if !ext.eq_ignore_ascii_case("png") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let id = stem.to_ascii_lowercase();
                if !is_safe_segment(&id) || id == "standard" {
                    continue;
                }
                let ver = mtime_tag(&path);
                let mut layers = BTreeMap::new();
                layers.insert(
                    "torso_base".to_string(),
                    format_layer_url(url_prefix, &id, "torso_base", ver),
                );
                map.entry(id.clone()).or_insert(ExternalSkin {
                    id,
                    label: stem.to_string(),
                    character: "mecha_shark".to_string(),
                    layers,
                });
            }
        }
    }

    map.into_values().collect()
}

/// Lightweight fingerprint of installed skins + file mtimes + `.active` marker for auto-reload watching.
pub fn skins_fingerprint() -> String {
    let list = discover_skins("skin://");
    let mut out = String::new();
    if let Some(act) = read_active_skin() {
        out.push_str("active=");
        out.push_str(&act);
        out.push(';');
    }
    for s in list {
        out.push_str(&s.id);
        out.push(':');
        out.push_str(&s.character);
        out.push(':');
        out.push_str(&s.label);
        for (k, v) in s.layers {
            out.push(',');
            out.push_str(&k);
            out.push('=');
            out.push_str(&v);
        }
        out.push('|');
    }
    out
}

/// Resolve a requested `(skin_id, layer_name)` safely to an on-disk PNG path.
pub fn resolve_skin_png(skin_id: &str, filename: &str) -> Option<PathBuf> {
    let id = skin_id.to_ascii_lowercase();
    if !is_safe_segment(&id) {
        return None;
    }
    let clean_name = filename.split('?').next().unwrap_or(filename);
    let layer_stem = clean_name.strip_suffix(".png")?;
    if !VALID_LAYERS.contains(&layer_stem) {
        return None;
    }

    for root in candidate_skin_roots() {
        // 1. Folder form: skins/<id>/<layer>.png
        let folder_cand = root.join(&id).join(format!("{layer_stem}.png"));
        if folder_cand.is_file() {
            return Some(folder_cand);
        }
        // 2. Single-file shorthand for torso_base: skins/<id>.png
        if layer_stem == "torso_base" {
            let file_cand = root.join(format!("{id}.png"));
            if file_cand.is_file() {
                return Some(file_cand);
            }
        }
    }
    None
}
