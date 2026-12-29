use crate::hook::tool_bubble;
use crate::skins;
use crate::WakeSignal;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

const VALID_STATES: &[&str] = &[
    "idle",
    "drowsy",
    "sleeping",
    "thinking",
    "working",
    "waiting",
    "responding",
    "done",
    "error",
];

pub const STATE_IDLE: u8 = 0;
pub const STATE_DROWSY: u8 = 1;
pub const STATE_SLEEPING: u8 = 2;
pub const STATE_ACTIVE: u8 = 3;

fn encode_state_code(s: &str) -> u8 {
    match s {
        "idle" => STATE_IDLE,
        "drowsy" => STATE_DROWSY,
        "sleeping" => STATE_SLEEPING,
        _ => STATE_ACTIVE,
    }
}

const MAX_TTL_SEC: f64 = 86_400.0;

fn sanitize_duration_sec(v: f64) -> f64 {
    if v.is_finite() && v > 0.0 {
        v.min(MAX_TTL_SEC)
    } else {
        0.0
    }
}

fn sanitize_ttl(ttl: Option<f64>) -> Option<f64> {
    ttl.and_then(|v| {
        if v.is_finite() && v > 0.0 {
            Some(v.min(MAX_TTL_SEC))
        } else {
            None
        }
    })
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn is_valid_state(s: &str) -> bool {
    VALID_STATES.contains(&s)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

fn truncate_ellipsis(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let head: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{}…", head.trim_end())
    }
}

struct ExtractRegexes {
    code_fence: Regex,
    md_link: Regex,
    bare_url: Regex,
    inline_md: Regex,
    hr_line: Regex,
    line_prefix: Regex,
    multi_space: Regex,
    term_punct: Regex,
}

fn regexes() -> &'static ExtractRegexes {
    static RE: OnceLock<ExtractRegexes> = OnceLock::new();
    RE.get_or_init(|| ExtractRegexes {
        code_fence: Regex::new(r"(?s)```.*?```").unwrap(),
        md_link: Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap(),
        bare_url: Regex::new(r"https?://\S+").unwrap(),
        inline_md: Regex::new(r"(\*\*|__|~~|`)").unwrap(),
        hr_line: Regex::new(r"^[-=|:+\s]{3,}$").unwrap(),
        line_prefix: Regex::new(r"^\s*(#{1,6}\s*|[-•*]\s*|\d+[.)]\s*|>+\s*)").unwrap(),
        multi_space: Regex::new(r"\s+").unwrap(),
        term_punct: Regex::new(r"[.!?。！？]$").unwrap(),
    })
}

pub fn extract_reply_sentences(text: &str, max_sentences: usize, max_chars: usize) -> Vec<String> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    let re = regexes();
    let s1 = re.code_fence.replace_all(text, "\n");
    let s2 = re.md_link.replace_all(&s1, "$1");
    let s3 = re.bare_url.replace_all(&s2, "");
    let s4 = re.inline_md.replace_all(&s3, "");

    let mut raw_sentences: Vec<String> = Vec::new();
    for raw_line in s4.lines() {
        let mut line = raw_line.trim().to_string();
        if line.is_empty() || re.hr_line.is_match(&line) {
            continue;
        }
        line = re.line_prefix.replace(&line, "").trim().to_string();
        line = re.multi_space.replace_all(&line, " ").trim().to_string();
        if line.chars().count() < 2 {
            continue;
        }

        // Split line on terminal punctuation followed by whitespace (zero Vec<char> allocation)
        let mut cur = String::with_capacity(line.len());
        let mut chars = line.chars().peekable();
        let mut parts: Vec<String> = Vec::new();
        while let Some(ch) = chars.next() {
            cur.push(ch);
            let is_term = matches!(ch, '.' | '!' | '?' | '。' | '！' | '？');
            let next_is_ws = chars.peek().map(|c| c.is_whitespace()).unwrap_or(false);
            if is_term && next_is_ws {
                let trimmed = cur.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
                cur.clear();
            }
        }
        let rem = cur.trim();
        if !rem.is_empty() {
            parts.push(rem.to_string());
        }

        for part in parts {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            let merge_prev = raw_sentences.last().map(|prev| {
                prev.chars().count() < 12
                    && !re.term_punct.is_match(prev)
                    && (prev.chars().count() + 1 + p.chars().count()) <= max_chars
            }).unwrap_or(false);

            if merge_prev {
                if let Some(last) = raw_sentences.last_mut() {
                    last.push(' ');
                    last.push_str(p);
                }
            } else {
                raw_sentences.push(p.to_string());
            }
            if raw_sentences.len() >= max_sentences + 2 {
                break;
            }
        }
        if raw_sentences.len() >= max_sentences + 2 {
            break;
        }
    }

    let mut result = Vec::new();
    for s in raw_sentences {
        let cleaned = s.trim();
        if cleaned.chars().count() < 3 {
            continue;
        }
        result.push(truncate_ellipsis(cleaned, max_chars));
        if result.len() >= max_sentences {
            break;
        }
    }
    result
}

fn brain_root_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|h| PathBuf::from(h).join(".gemini").join("antigravity").join("brain"))
}

fn codex_sessions_root_dir() -> Option<PathBuf> {
    if let Some(codex_home) = std::env::var_os("CODEX_HOME") {
        let p = PathBuf::from(codex_home);
        if !p.as_os_str().is_empty() {
            return Some(p.join("sessions"));
        }
    }
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|h| PathBuf::from(h).join(".codex").join("sessions"))
}

fn prefer_compact_transcript_path(path: &Path) -> PathBuf {
    let is_full = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("transcript_full.jsonl"))
        .unwrap_or(false);
    if is_full {
        let compact = path.with_file_name("transcript.jsonl");
        if compact.is_file() || !path.is_file() {
            return compact;
        }
    }
    path.to_path_buf()
}

fn find_transcript_files(brain_root: &Path) -> Vec<PathBuf> {
    let mut cands: Vec<(f64, PathBuf)> = Vec::new();
    let Ok(entries) = fs::read_dir(brain_root) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let cand = entry
            .path()
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if cand.is_file() {
            let mt = fs::metadata(&cand)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs_f64())
                .unwrap_or(0.0);
            cands.push((mt, cand));
        }
    }
    cands.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    cands.into_iter().map(|(_, p)| p).collect()
}

fn walk_codex_rollouts(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let p = entry.path();
        if ft.is_dir() {
            walk_codex_rollouts(&p, depth + 1, out);
        } else if ft.is_file() {
            let is_jsonl = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("jsonl"))
                .unwrap_or(false);
            if is_jsonl {
                out.push(p);
            }
        }
    }
}

fn find_codex_rollout_files(sessions_root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if sessions_root.is_dir() {
        walk_codex_rollouts(sessions_root, 0, &mut out);
    }
    // Filenames are `rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl`; reverse-sorting by filename
    // places the newest threads first even when Windows NTFS freezes `mtime` on open handles.
    out.sort_by(|a, b| {
        let fa = a.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let fb = b.file_name().and_then(|s| s.to_str()).unwrap_or("");
        fb.cmp(fa)
    });
    out
}

fn canonicalize_allowed_transcript(path: &Path) -> Option<(PathBuf, AgentKind)> {
    let preferred = prefer_compact_transcript_path(path);
    let effective = if preferred.is_file() {
        preferred
    } else if path.is_file() {
        path.to_path_buf()
    } else {
        return None;
    };
    let canon_p = fs::canonicalize(&effective).ok()?;
    if let Some(brain_dir) = brain_root_dir() {
        if let Ok(canon_root) = fs::canonicalize(&brain_dir) {
            if canon_p.starts_with(&canon_root) {
                return Some((canon_p, AgentKind::Antigravity));
            }
        }
    }
    if let Some(codex_dir) = codex_sessions_root_dir() {
        if let Ok(canon_root) = fs::canonicalize(&codex_dir) {
            if canon_p.starts_with(&canon_root) {
                return Some((canon_p, AgentKind::Codex));
            }
        }
    }
    None
}

fn read_tail_utf8_with_len(path: &Path, max_bytes: u64) -> Option<(String, u64)> {
    let mut f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let start = size.saturating_sub(max_bytes);
    let expected = (size - start).min(max_bytes) as usize;
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity(expected);
    f.read_to_end(&mut buf).ok()?;
    Some((String::from_utf8_lossy(&buf).into_owned(), size))
}

#[cfg(test)]
fn read_tail_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    read_tail_utf8_with_len(path, max_bytes).map(|(s, _)| s)
}

fn normalize_transcript_key_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or_else(|| raw.into_owned());
    #[cfg(windows)]
    let normalized = stripped.replace('/', "\\").to_ascii_lowercase();
    #[cfg(not(windows))]
    let normalized = stripped;
    // Unify `transcript_full.jsonl` and `transcript.jsonl` into one canonical key so
    // hooks and the watcher never double-announce the same turn.
    if let Some(prefix) = normalized.strip_suffix("transcript_full.jsonl") {
        format!("{prefix}transcript.jsonl")
    } else {
        normalized
    }
}

fn extract_codex_content_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    let Some(arr) = val.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for item in arr {
        if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join("\n")
}

fn build_codex_reply_key(norm_path: &str, turn_id: &str, text: &str) -> String {
    let head: String = text.trim().chars().take(28).collect();
    format!("{norm_path}#codex:{turn_id}:{head}")
}

fn parse_latest_reply_from_raw(
    raw: &str,
    norm_path: &str,
    max_sentences: usize,
    max_chars: usize,
    stop_at_user_input: bool,
) -> Option<(String, Vec<String>)> {
    for line in raw.lines().rev() {
        let ln = line.trim();
        if ln.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(ln) else {
            continue;
        };
        let Some(map) = obj.as_object() else {
            continue;
        };
        let typ = map.get("type").and_then(|v| v.as_str()).unwrap_or("");

        // Codex rollout JSONL formats (`event_msg` / `response_item`)
        if typ == "event_msg" {
            if let Some(payload) = map.get("payload") {
                let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if stop_at_user_input && matches!(ptype, "task_started" | "user_message") {
                    return None;
                }
                if ptype == "task_complete" || ptype == "turn_complete" || ptype == "turn_completed" {
                    let msg = payload
                        .get("last_agent_message")
                        .or_else(|| payload.get("last_assistant_message"))
                        .or_else(|| payload.get("message"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let sents = extract_reply_sentences(msg, max_sentences, max_chars);
                    if !sents.is_empty() {
                        let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                        let key = build_codex_reply_key(norm_path, turn_id, &sents[0]);
                        return Some((key, sents));
                    }
                } else if ptype == "item_completed" {
                    if let Some(item) = payload.get("item") {
                        let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if stop_at_user_input && itype == "UserMessage" {
                            return None;
                        }
                        let phase = item.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                        if itype == "AgentMessage" && (phase == "final_answer" || phase == "final") {
                            let msg = extract_codex_content_text(item.get("content"));
                            let sents = extract_reply_sentences(&msg, max_sentences, max_chars);
                            if !sents.is_empty() {
                                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                                let key = build_codex_reply_key(norm_path, turn_id, &sents[0]);
                                return Some((key, sents));
                            }
                        }
                    }
                }
            }
            continue;
        }
        if typ == "response_item" {
            if let Some(payload) = map.get("payload") {
                let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let role = payload.get("role").and_then(|v| v.as_str()).unwrap_or("");
                if stop_at_user_input && ptype == "message" && role == "user" {
                    return None;
                }
                let phase = payload.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                if ptype == "message" && role == "assistant" && (phase == "final_answer" || phase == "final") {
                    let msg = extract_codex_content_text(payload.get("content"));
                    let sents = extract_reply_sentences(&msg, max_sentences, max_chars);
                    if !sents.is_empty() {
                        let turn_id = payload
                            .get("internal_chat_message_metadata_passthrough")
                            .and_then(|m| m.get("turn_id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let key = build_codex_reply_key(norm_path, turn_id, &sents[0]);
                        return Some((key, sents));
                    }
                }
            }
            continue;
        }

        // Antigravity transcript.jsonl format
        let src = map.get("source").and_then(|v| v.as_str()).unwrap_or("");
        if stop_at_user_input && (typ == "USER_INPUT" || src == "USER_EXPLICIT") {
            return None;
        }
        let status = map.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if status.eq_ignore_ascii_case("CANCELED") {
            continue;
        }
        let is_model_reply = typ == "PLANNER_RESPONSE"
            || (src == "MODEL" && typ != "GENERIC" && typ != "TOOL_RESULT");
        if !is_model_reply {
            continue;
        }
        let content = map
            .get("content")
            .or_else(|| map.get("response"))
            .or_else(|| map.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if content.trim().is_empty() || content.trim_start().starts_with("Created At:") {
            continue;
        }
        let sents = extract_reply_sentences(content, max_sentences, max_chars);
        if !sents.is_empty() {
            let step_idx = map
                .get("step_index")
                .map(|v| v.to_string())
                .unwrap_or_default();
            let created_at = map
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let head: String = sents[0].chars().take(28).collect();
            let key = format!("{norm_path}#{step_idx}:{created_at}:{head}");
            return Some((key, sents));
        }
    }
    None
}

fn read_latest_reply_from_file(
    path: &Path,
    max_sentences: usize,
    max_chars: usize,
    stop_at_user_input: bool,
) -> Option<(String, Vec<String>)> {
    const FAST_TAIL_BYTES: u64 = 16_384;
    const FULL_TAIL_BYTES: u64 = 524_288;
    let norm_path = normalize_transcript_key_path(path);
    let (fast_raw, total_len) = read_tail_utf8_with_len(path, FAST_TAIL_BYTES)?;
    if let Some(found) =
        parse_latest_reply_from_raw(&fast_raw, &norm_path, max_sentences, max_chars, stop_at_user_input)
    {
        return Some(found);
    }
    if stop_at_user_input
        && fast_raw.lines().rev().any(|ln| {
            let Ok(v) = serde_json::from_str::<Value>(ln.trim()) else {
                return false;
            };
            let typ = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            let src = v.get("source").and_then(|x| x.as_str()).unwrap_or("");
            typ == "USER_INPUT" || src == "USER_EXPLICIT"
        })
    {
        return None;
    }
    if total_len <= FAST_TAIL_BYTES {
        return None;
    }
    let (full_raw, _) = read_tail_utf8_with_len(path, FULL_TAIL_BYTES)?;
    parse_latest_reply_from_raw(&full_raw, &norm_path, max_sentences, max_chars, stop_at_user_input)
}

fn extract_latest_reply_info(
    transcript_path: Option<&str>,
    max_sentences: usize,
    max_chars: usize,
    max_age_sec: f64,
    stop_at_user_input: bool,
) -> Option<(String, Vec<String>)> {
    if let Some(tp) = transcript_path.filter(|s| !s.trim().is_empty()) {
        if let Some((canon_p, _)) = canonicalize_allowed_transcript(Path::new(tp)) {
            return read_latest_reply_from_file(&canon_p, max_sentences, max_chars, stop_at_user_input);
        }
        // When an explicit transcriptPath was supplied (including Turn 0 of a brand-new conversation
        // before the file exists on disk), NEVER fall back to scanning all other conversations /
        // Codex sessions synchronously inside the 350ms hook timeout.
        return None;
    }
    let now = now_secs();
    let mut cands: Vec<(f64, PathBuf)> = Vec::new();
    if let Some(root) = brain_root_dir().filter(|r| r.is_dir()) {
        for p in find_transcript_files(&root) {
            if let Ok(meta) = fs::metadata(&p) {
                if let Ok(mt) = meta.modified() {
                    if let Ok(dur) = mt.duration_since(UNIX_EPOCH) {
                        let secs = dur.as_secs_f64();
                        if (now - secs) <= max_age_sec {
                            cands.push((secs, p));
                        }
                    }
                }
            }
        }
    }
    if let Some(codex_root) = codex_sessions_root_dir().filter(|r| r.is_dir()) {
        for p in find_codex_rollout_files(&codex_root) {
            if let Ok(meta) = fs::metadata(&p) {
                if let Ok(mt) = meta.modified() {
                    if let Ok(dur) = mt.duration_since(UNIX_EPOCH) {
                        let secs = dur.as_secs_f64();
                        if (now - secs) <= max_age_sec {
                            cands.push((secs, p));
                        }
                    }
                }
            }
        }
    }
    cands.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    for (_, p) in cands.into_iter().take(4) {
        if let Some(res) = read_latest_reply_from_file(&p, max_sentences, max_chars, stop_at_user_input) {
            return Some(res);
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WidgetStateSnapshot {
    pub state: String,
    pub source: String,
    #[serde(rename = "activeAgent")]
    pub active_agent: Option<String>,
    pub detail: String,
    pub bubble: String,
    pub bubbles: Vec<String>,
    pub camera: Option<String>,
    #[serde(rename = "workSec")]
    pub work_sec: f64,
    pub seq: u64,
    #[serde(rename = "updatedAt")]
    pub updated_at: f64,
}

#[derive(Debug, Clone)]
pub struct SeqStep {
    pub state: String,
    pub duration: f64,
    pub min_duration: f64,
    pub detail: String,
    pub camera: Option<String>,
    pub bubble: String,
    pub bubbles: Vec<String>,
    pub extract_bubble: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentKind {
    Antigravity,
    Codex,
    Manual,
}

impl AgentKind {
    pub fn from_source(source: &str) -> Self {
        if source.starts_with("codex:") {
            AgentKind::Codex
        } else if source.starts_with("hook:") || source == "watcher" || source.starts_with("uia-") {
            AgentKind::Antigravity
        } else {
            AgentKind::Manual
        }
    }

    pub fn as_id(self) -> Option<&'static str> {
        match self {
            AgentKind::Antigravity => Some("antigravity"),
            AgentKind::Codex => Some("codex"),
            AgentKind::Manual => None,
        }
    }
}

fn is_active_agent_state(state: &str) -> bool {
    matches!(state, "thinking" | "working" | "waiting" | "responding" | "error")
}

#[derive(Debug, Clone, Copy)]
pub struct UiaWatchStatus {
    pub active: bool,
    pub turn_epoch: u64,
    pub baseline_epoch: u64,
}

struct InnerState {
    seq: u64,
    timer_gen: u64,
    started_at: f64,
    work_sec: f64,
    idle_sec: f64,
    work_last_ts: f64,
    last_reply_key: Option<String>,
    turn_start_reply_key: Option<String>,
    reply_cursor_seeded: bool,
    active_agent: Option<AgentKind>,
    last_agent: Option<AgentKind>,
    active_agent_updated_at: f64,
    codex_turn_active_until: f64,
    turn_active: bool,
    turn_started_at: f64,
    turn_epoch: u64,
    baseline_epoch: u64,
    uia_stream_active_this_turn: bool,
    uia_stream_started_at: f64,
    uia_stream_bubbles: Vec<String>,
    announced_heads: Vec<(f64, String)>,
    active_transcript_hint: Option<PathBuf>,
    active_codex_transcript_hint: Option<PathBuf>,
    current: WidgetStateSnapshot,
}

fn norm_bubble_head(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .take(22)
        .collect()
}

pub struct StateHub {
    inner: Mutex<InnerState>,
    state_code: AtomicU8,
    uia_wake: WakeSignal,
    tx: broadcast::Sender<WidgetStateSnapshot>,
    rt_handle: Mutex<Option<tokio::runtime::Handle>>,
    on_emit: Mutex<Option<Arc<dyn Fn(&WidgetStateSnapshot) + Send + Sync>>>,
    on_skins_reload: Mutex<Option<Arc<dyn Fn(Option<String>) + Send + Sync>>>,
}

impl StateHub {
    pub fn new() -> Arc<Self> {
        let now = now_secs();
        let (tx, _) = broadcast::channel(64);
        Arc::new(Self {
            inner: Mutex::new(InnerState {
                seq: 0,
                timer_gen: 0,
                started_at: now,
                work_sec: 0.0,
                idle_sec: 0.0,
                work_last_ts: now,
                last_reply_key: None,
                turn_start_reply_key: None,
                reply_cursor_seeded: false,
                active_agent: None,
                last_agent: None,
                active_agent_updated_at: 0.0,
                codex_turn_active_until: 0.0,
                turn_active: false,
                turn_started_at: 0.0,
                turn_epoch: 0,
                baseline_epoch: 0,
                uia_stream_active_this_turn: false,
                uia_stream_started_at: 0.0,
                uia_stream_bubbles: Vec::new(),
                announced_heads: Vec::new(),
                active_transcript_hint: None,
                active_codex_transcript_hint: None,
                current: WidgetStateSnapshot {
                    state: "idle".to_string(),
                    source: "init".to_string(),
                    active_agent: None,
                    detail: String::new(),
                    bubble: String::new(),
                    bubbles: Vec::new(),
                    camera: None,
                    work_sec: 0.0,
                    seq: 0,
                    updated_at: now,
                },
            }),
            state_code: AtomicU8::new(STATE_IDLE),
            uia_wake: WakeSignal::new(),
            tx,
            rt_handle: Mutex::new(tokio::runtime::Handle::try_current().ok()),
            on_emit: Mutex::new(None),
            on_skins_reload: Mutex::new(None),
        })
    }

    pub fn seed_initial_reply_key_if_unset(&self, key: Option<String>) {
        let mut g = self.lock_inner();
        g.reply_cursor_seeded = true;
        if let Some(k) = key {
            if g.last_reply_key.is_none() {
                g.last_reply_key = Some(k.clone());
            }
            if g.turn_start_reply_key.is_none() {
                g.turn_start_reply_key = Some(k);
            }
        }
    }

    pub fn record_announced_reply_key(&self, key: String) {
        let mut g = self.lock_inner();
        g.reply_cursor_seeded = true;
        g.last_reply_key = Some(key);
    }

    /// Lock-free, zero-allocation state category read for background pollers.
    pub fn current_state_code(&self) -> u8 {
        self.state_code.load(Ordering::Relaxed)
    }

    pub fn set_active_transcript_hint(&self, transcript_path: Option<&str>) {
        let Some(tp) = transcript_path.filter(|s| !s.trim().is_empty()) else {
            return;
        };
        let raw_path = Path::new(tp);
        let preferred = prefer_compact_transcript_path(raw_path);
        let existing = if preferred.is_file() {
            Some(preferred.as_path())
        } else if raw_path.is_file() {
            Some(raw_path)
        } else {
            None
        };

        if let Some(file_p) = existing {
            let Ok(canon_p) = fs::canonicalize(file_p) else {
                return;
            };
            if let Some(brain_dir) = brain_root_dir() {
                if let Ok(canon_root) = fs::canonicalize(&brain_dir) {
                    if let Ok(rel) = canon_p.strip_prefix(&canon_root) {
                        // Re-join onto non-UNC `brain_dir` so keys match `find_transcript_files(&root)` on Windows
                        let normalized = prefer_compact_transcript_path(&brain_dir.join(rel));
                        let mut g = self.lock_inner();
                        g.active_transcript_hint = Some(normalized);
                        return;
                    }
                }
            }
            if let Some(codex_dir) = codex_sessions_root_dir() {
                if let Ok(canon_root) = fs::canonicalize(&codex_dir) {
                    if let Ok(rel) = canon_p.strip_prefix(&canon_root) {
                        let normalized = codex_dir.join(rel);
                        let mut g = self.lock_inner();
                        g.active_codex_transcript_hint = Some(normalized);
                    }
                }
            }
            return;
        }

        // Brand-new Turn 0 conversation: transcript.jsonl may not exist on disk yet.
        // Validate path traversal safety + canonical ancestor inside `brain_dir` so the
        // 350ms hot loop picks it up the instant Antigravity creates the file.
        if preferred
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return;
        }
        if let Some(brain_dir) = brain_root_dir() {
            if let Ok(canon_root) = fs::canonicalize(&brain_dir) {
                let mut cur: Option<&Path> = Some(preferred.as_path());
                let mut rel_parts: Vec<&std::ffi::OsStr> = Vec::new();
                while let Some(node) = cur {
                    if node.exists() {
                        if let Ok(canon_node) = fs::canonicalize(node) {
                            if let Ok(existing_rel) = canon_node.strip_prefix(&canon_root) {
                                let mut normalized = brain_dir.join(existing_rel);
                                for part in rel_parts.into_iter().rev() {
                                    normalized.push(part);
                                }
                                let normalized = prefer_compact_transcript_path(&normalized);
                                let mut g = self.lock_inner();
                                g.active_transcript_hint = Some(normalized);
                            }
                        }
                        break;
                    }
                    if let Some(name) = node.file_name() {
                        rel_parts.push(name);
                    } else {
                        break;
                    }
                    cur = node.parent();
                }
            }
        }
    }

    pub fn active_transcript_hint(&self) -> Option<PathBuf> {
        let g = self.lock_inner();
        g.active_transcript_hint.clone()
    }

    pub fn active_codex_transcript_hint(&self) -> Option<PathBuf> {
        let g = self.lock_inner();
        g.active_codex_transcript_hint.clone()
    }

    pub fn mark_codex_turn_activity(&self, active: bool) {
        let mut g = self.lock_inner();
        g.codex_turn_active_until = if active { now_secs() + 180.0 } else { 0.0 };
    }

    pub fn is_codex_turn_active(&self) -> bool {
        let g = self.lock_inner();
        g.codex_turn_active_until > now_secs()
    }

    /// Last-Active-Wins arbitration with active-agent protection:
    /// while one agent owns an active state (`thinking`/`working`/`waiting`/`responding`/`error`),
    /// passive events (`idle`/`done`) from the other agent are ignored so they never erase live work.
    fn should_ignore_for_arbitration(
        g: &InnerState,
        source: &str,
        incoming_state: &str,
        now: f64,
    ) -> bool {
        let incoming = AgentKind::from_source(source);
        if incoming == AgentKind::Manual {
            return false;
        }
        if let Some(owner) = g.active_agent {
            if owner != incoming {
                let owner_busy = is_active_agent_state(&g.current.state)
                    && (now - g.active_agent_updated_at) < 180.0;
                if owner_busy && !is_active_agent_state(incoming_state) {
                    return true;
                }
            }
        }
        false
    }

    pub fn attach_runtime(&self, handle: tokio::runtime::Handle) {
        if let Ok(mut guard) = self.rt_handle.lock() {
            *guard = Some(handle);
        }
    }

    fn spawn_task<F>(&self, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if let Ok(h) = tokio::runtime::Handle::try_current() {
            h.spawn(fut);
            return;
        }
        if let Ok(guard) = self.rt_handle.lock() {
            if let Some(h) = guard.as_ref() {
                h.spawn(fut);
                return;
            }
        }
        let _ = std::thread::spawn(move || {
            if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
            {
                rt.block_on(fut);
            }
        });
    }

    pub fn set_emitter<F>(&self, cb: F)
    where
        F: Fn(&WidgetStateSnapshot) + Send + Sync + 'static,
    {
        if let Ok(mut guard) = self.on_emit.lock() {
            *guard = Some(Arc::new(cb));
        }
    }

    pub fn set_skins_reload_handler<F>(&self, cb: F)
    where
        F: Fn(Option<String>) + Send + Sync + 'static,
    {
        if let Ok(mut guard) = self.on_skins_reload.lock() {
            *guard = Some(Arc::new(cb));
        }
    }

    pub fn trigger_skins_reload(&self, activate: Option<String>) {
        let cb = self
            .on_skins_reload
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(Arc::clone));
        if let Some(cb) = cb {
            cb(activate);
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WidgetStateSnapshot> {
        self.tx.subscribe()
    }

    pub fn client_count(&self) -> usize {
        self.tx.receiver_count()
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, InnerState> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn uptime(&self) -> f64 {
        let g = self.lock_inner();
        ((now_secs() - g.started_at) * 10.0).round() / 10.0
    }

    fn advance_work_clock(g: &mut InnerState, now: f64, next_state: Option<&str>) {
        let elapsed = (now - g.work_last_ts).max(0.0);
        g.work_last_ts = now;
        let prev = g.current.state.as_str();
        if prev == "thinking" || prev == "working" {
            g.idle_sec = 0.0;
            g.work_sec += elapsed;
        } else if prev == "idle" || prev == "drowsy" || prev == "sleeping" {
            g.idle_sec += elapsed;
            if g.idle_sec >= 300.0 || prev == "drowsy" || prev == "sleeping" {
                g.work_sec = 0.0;
            } else {
                g.work_sec = (g.work_sec - elapsed * 2.0).max(0.0);
            }
        } else {
            g.idle_sec = 0.0;
        }
        if next_state == Some("done") && prev != "done" {
            g.work_sec = (g.work_sec - 45.0).max(0.0);
        } else if matches!(next_state, Some("drowsy" | "sleeping")) {
            g.idle_sec = g.idle_sec.max(300.0);
            g.work_sec = 0.0;
        }
    }

    pub fn snapshot(&self) -> WidgetStateSnapshot {
        let mut g = self.lock_inner();
        let now = now_secs();
        Self::advance_work_clock(&mut g, now, None);
        let mut snap = g.current.clone();
        snap.work_sec = (g.work_sec * 10.0).round() / 10.0;
        snap
    }

    fn emit_snapshot(&self, snap: &WidgetStateSnapshot) {
        let _ = self.tx.send(snap.clone());
        let cb = self
            .on_emit
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(Arc::clone));
        if let Some(cb) = cb {
            cb(snap);
        }
    }

    fn apply_locked(
        &self,
        g: &mut InnerState,
        state: &str,
        source: &str,
        detail: &str,
        camera: Option<String>,
        bubble: &str,
        bubbles: Vec<String>,
    ) -> WidgetStateSnapshot {
        let mut clean_bubbles: Vec<String> = bubbles
            .into_iter()
            .map(|b| truncate_chars(b.trim(), 140))
            .filter(|b| !b.is_empty())
            .take(3)
            .collect();
        let mut clean_bubble = truncate_chars(bubble.trim(), 140);
        if clean_bubbles.is_empty() && !clean_bubble.is_empty() {
            clean_bubbles.push(clean_bubble.clone());
        }
        if !clean_bubbles.is_empty() && clean_bubble.is_empty() {
            clean_bubble = clean_bubbles[0].clone();
        }

        let now = now_secs();
        Self::advance_work_clock(g, now, Some(state));
        let incoming = AgentKind::from_source(source);
        match incoming {
            AgentKind::Antigravity | AgentKind::Codex => {
                if is_active_agent_state(state) {
                    g.active_agent = Some(incoming);
                    g.last_agent = Some(incoming);
                    g.active_agent_updated_at = now;
                } else if state == "idle" && g.active_agent == Some(incoming) {
                    g.active_agent = None;
                    g.last_agent = Some(incoming);
                } else if g.last_agent.is_none() {
                    g.last_agent = Some(incoming);
                }
            }
            AgentKind::Manual => {
                if matches!(state, "idle" | "drowsy" | "sleeping") {
                    g.active_agent = None;
                }
            }
        }
        let reported_agent = g
            .active_agent
            .or(g.last_agent)
            .and_then(|k| k.as_id())
            .map(|s| s.to_string());
        g.seq += 1;
        let snap = WidgetStateSnapshot {
            state: state.to_string(),
            source: source.to_string(),
            active_agent: reported_agent,
            detail: detail.to_string(),
            bubble: clean_bubble,
            bubbles: clean_bubbles,
            camera,
            work_sec: (g.work_sec * 10.0).round() / 10.0,
            seq: g.seq,
            updated_at: now,
        };
        g.current = snap.clone();
        self.state_code.store(encode_state_code(state), Ordering::Relaxed);
        snap
    }

    fn apply_if_gen_and_broadcast(
        &self,
        expected_gen: u64,
        required_current_state: Option<&str>,
        state: &str,
        source: &str,
        detail: &str,
        camera: Option<String>,
        bubble: &str,
        bubbles: Vec<String>,
    ) -> Option<WidgetStateSnapshot> {
        let snap = {
            let mut g = self.lock_inner();
            if g.timer_gen != expected_gen {
                return None;
            }
            if let Some(req) = required_current_state {
                if g.current.state != req {
                    return None;
                }
            }
            self.apply_locked(&mut g, state, source, detail, camera, bubble, bubbles)
        };
        self.emit_snapshot(&snap);
        Some(snap)
    }

    pub fn set_state(
        self: &Arc<Self>,
        state: &str,
        source: &str,
        detail: &str,
        camera: Option<String>,
        ttl: Option<f64>,
        next_state: &str,
        bubble: &str,
        bubbles: Vec<String>,
    ) -> Result<WidgetStateSnapshot, String> {
        if !is_valid_state(state) {
            return Err(format!("Invalid state '{state}'"));
        }
        let next = if is_valid_state(next_state) {
            next_state.to_string()
        } else {
            "idle".to_string()
        };

        let (gen, payload, applied) = {
            let mut g = self.lock_inner();
            let now = now_secs();
            if Self::should_ignore_for_arbitration(&g, source, state, now) {
                (g.timer_gen, g.current.clone(), false)
            } else {
                g.timer_gen = g.timer_gen.wrapping_add(1);
                let gen = g.timer_gen;
                let snap = self.apply_locked(&mut g, state, source, detail, camera, bubble, bubbles);
                (gen, snap, true)
            }
        };

        if !applied {
            return Ok(payload);
        }
        self.emit_snapshot(&payload);

        if let Some(ttl_sec) = sanitize_ttl(ttl) {
            let hub = Arc::clone(self);
            self.spawn_task(async move {
                tokio::time::sleep(Duration::from_secs_f64(ttl_sec)).await;
                let _ = hub.apply_if_gen_and_broadcast(
                    gen,
                    None,
                    &next,
                    "auto-decay",
                    "",
                    None,
                    "",
                    Vec::new(),
                );
            });
        }

        Ok(payload)
    }

    pub fn uia_watch_status(&self) -> UiaWatchStatus {
        let mut g = self.lock_inner();
        if g.turn_active && (now_secs() - g.turn_started_at) > 240.0 {
            g.turn_active = false;
        }
        UiaWatchStatus {
            active: g.turn_active,
            turn_epoch: g.turn_epoch,
            baseline_epoch: g.baseline_epoch,
        }
    }

    /// Block with 0% CPU while no Antigravity turn is active; wakes immediately on `mark_turn_activity()`.
    pub fn wait_for_uia_turn(&self) {
        self.uia_wake
            .wait_while_dormant(|| !self.uia_watch_status().active);
    }

    /// Interruptible sleep for the active UIA loop so turn transitions wake immediately.
    pub fn sleep_uia(&self, dur: Duration) {
        self.uia_wake.sleep_interruptible(dur);
    }

    /// Lightweight read of current state metadata without cloning full snapshot bubbles.
    pub fn state_and_source(&self) -> (String, String, String, f64) {
        let g = self.lock_inner();
        (
            g.current.state.clone(),
            g.current.source.clone(),
            g.current.detail.clone(),
            g.current.updated_at,
        )
    }

    pub fn mark_turn_activity(&self, new_turn: bool, bump_baseline: bool) {
        {
            let mut g = self.lock_inner();
            g.turn_active = true;
            g.turn_started_at = now_secs();
            if new_turn {
                g.turn_epoch = g.turn_epoch.wrapping_add(1);
                g.uia_stream_active_this_turn = false;
                g.uia_stream_started_at = 0.0;
                g.uia_stream_bubbles.clear();
            } else if bump_baseline {
                g.baseline_epoch = g.baseline_epoch.wrapping_add(1);
                g.uia_stream_active_this_turn = false;
                g.uia_stream_bubbles.clear();
            }
        }
        self.uia_wake.notify();
    }

    pub fn mark_turn_ended(&self) {
        {
            let mut g = self.lock_inner();
            g.turn_active = false;
        }
        self.uia_wake.notify();
    }

    fn prune_and_filter_announced(g: &mut InnerState, bubbles: Vec<String>) -> Vec<String> {
        let now = now_secs();
        g.announced_heads.retain(|(ts, _)| (now - *ts) <= 90.0);
        let mut out = Vec::new();
        for b in bubbles {
            let head = norm_bubble_head(&b);
            if head.chars().count() >= 8 && g.announced_heads.iter().any(|(_, h)| h == &head) {
                continue;
            }
            if head.chars().count() >= 8 {
                g.announced_heads.push((now, head));
            }
            out.push(b);
        }
        out
    }

    /// Push a real-time streaming response update detected via Windows UI Automation.
    pub fn on_uia_stream_update(self: &Arc<Self>, bubbles: Vec<String>, is_final: bool) {
        let clean: Vec<String> = bubbles
            .into_iter()
            .map(|b| truncate_chars(b.trim(), 140))
            .filter(|b| !b.is_empty())
            .take(3)
            .collect();

        let (should_broadcast, schedule_timer, gen, filtered) = {
            let mut g = self.lock_inner();
            if !g.turn_active {
                return;
            }
            let now = now_secs();
            g.turn_started_at = now;
            let already_resp = g.current.state == "responding";
            let same_bubbles = clean == g.current.bubbles || (clean.is_empty() && already_resp);
            if already_resp && same_bubbles && !is_final {
                (false, false, g.timer_gen, Vec::new())
            } else {
                let newly = Self::prune_and_filter_announced(&mut g, clean.clone());
                if !clean.is_empty() && newly.is_empty() {
                    if is_final && (already_resp || g.uia_stream_active_this_turn) {
                        // All sentences were already announced during live streaming of this turn;
                        // upgrade the pending decay timer to `done -> idle` without re-sending duplicate bubbles.
                        g.timer_gen = g.timer_gen.wrapping_add(1);
                        if already_resp {
                            g.current.detail = "replying".to_string();
                        }
                        (!already_resp, true, g.timer_gen, Vec::new())
                    } else {
                        // Every sentence in this update was already announced (e.g. previous turn still visible in DOM)
                        (false, false, g.timer_gen, Vec::new())
                    }
                } else {
                    if !g.uia_stream_active_this_turn {
                        g.uia_stream_active_this_turn = true;
                        g.uia_stream_started_at = now;
                    }
                    if !clean.is_empty() {
                        g.uia_stream_bubbles = clean.clone();
                    }
                    g.timer_gen = g.timer_gen.wrapping_add(1);
                    (true, true, g.timer_gen, newly)
                }
            }
        };

        if !schedule_timer {
            return;
        }
        if should_broadcast {
            let first = filtered.first().cloned().unwrap_or_default();
            let detail = if is_final { "replying" } else { "streaming" };
            if self
                .apply_if_gen_and_broadcast(
                    gen,
                    None,
                    "responding",
                    "uia-stream",
                    detail,
                    None,
                    &first,
                    filtered,
                )
                .is_none()
            {
                return;
            }
        }

        // Short safety auto-decay so `responding` never lingers if streaming pauses or `Stop` hook is disabled
        let decay_sec = if is_final { 1.4 } else { 4.8 };
        let next_st = if is_final { "done" } else { "working" };
        let hub = Arc::clone(self);
        self.spawn_task(async move {
            tokio::time::sleep(Duration::from_secs_f64(decay_sec)).await;
            if next_st == "done" {
                let valid = {
                    let g = hub.lock_inner();
                    g.timer_gen == gen && g.current.state == "responding"
                };
                if valid {
                    let _ = hub.set_sequence(
                        vec![
                            SeqStep {
                                state: "done".to_string(),
                                duration: 3.8,
                                min_duration: 3.8,
                                detail: "done".to_string(),
                                camera: None,
                                bubble: String::new(),
                                bubbles: Vec::new(),
                                extract_bubble: false,
                            },
                            SeqStep {
                                state: "idle".to_string(),
                                duration: 0.0,
                                min_duration: 0.0,
                                detail: String::new(),
                                camera: None,
                                bubble: String::new(),
                                bubbles: Vec::new(),
                                extract_bubble: false,
                            },
                        ],
                        "uia-finish",
                        "done",
                        None,
                    );
                }
            } else {
                // Transition to `working` atomically on matching `gen`, then arm a 300s safety TTL to `idle`
                let next_gen = {
                    let mut g = hub.lock_inner();
                    if g.timer_gen == gen && g.current.state == "responding" {
                        g.timer_gen = g.timer_gen.wrapping_add(1);
                        let ng = g.timer_gen;
                        let snap = hub.apply_locked(
                            &mut g,
                            "working",
                            "uia-stream",
                            "",
                            None,
                            "",
                            Vec::new(),
                        );
                        Some((ng, snap))
                    } else {
                        None
                    }
                };
                if let Some((ng, snap)) = next_gen {
                    hub.emit_snapshot(&snap);
                    tokio::time::sleep(Duration::from_secs(300)).await;
                    let _ = hub.apply_if_gen_and_broadcast(
                        ng,
                        None,
                        "idle",
                        "auto-decay",
                        "",
                        None,
                        "",
                        Vec::new(),
                    );
                }
            }
        });
    }

    /// Transition cleanly into/out of `waiting` when Antigravity pauses for permission or choice input.
    pub fn on_uia_waiting_state(self: &Arc<Self>, waiting: bool, detail: &str, bubble: &str) {
        let transition = {
            let mut g = self.lock_inner();
            if !g.turn_active {
                return;
            }
            g.turn_started_at = now_secs();
            if waiting {
                if g.current.state == "waiting"
                    && (g.current.detail == detail || g.current.source == "watcher")
                {
                    None
                } else {
                    g.timer_gen = g.timer_gen.wrapping_add(1);
                    let list = if bubble.is_empty() { Vec::new() } else { vec![bubble.to_string()] };
                    let snap = self.apply_locked(&mut g, "waiting", "uia-wait", detail, None, bubble, list);
                    Some((g.timer_gen, snap, false))
                }
            } else if g.current.state == "waiting" {
                g.timer_gen = g.timer_gen.wrapping_add(1);
                let snap = self.apply_locked(&mut g, "working", "uia-wait", "resumed", None, "", Vec::new());
                Some((g.timer_gen, snap, true))
            } else {
                None
            }
        };
        if let Some((gen, snap, arm_working_ttl)) = transition {
            self.emit_snapshot(&snap);
            if arm_working_ttl {
                let hub = Arc::clone(self);
                self.spawn_task(async move {
                    tokio::time::sleep(Duration::from_secs(300)).await;
                    let _ = hub.apply_if_gen_and_broadcast(
                        gen,
                        None,
                        "idle",
                        "auto-decay",
                        "",
                        None,
                        "",
                        Vec::new(),
                    );
                });
            }
        }
    }

    pub fn sync_turn_cursor(&self, transcript_path: Option<&str>) {
        let key = extract_latest_reply_info(transcript_path, 3, 96, 240.0, false).map(|(k, _)| k);
        let mut g = self.lock_inner();
        g.reply_cursor_seeded = true;
        if let Some(k) = key {
            g.last_reply_key = Some(k.clone());
            g.turn_start_reply_key = Some(k);
        }
    }

    pub fn consume_new_reply(&self, transcript_path: Option<&str>) -> Vec<String> {
        let Some((key, sents)) = extract_latest_reply_info(transcript_path, 3, 96, 240.0, true) else {
            return Vec::new();
        };
        let mut g = self.lock_inner();
        if !g.reply_cursor_seeded {
            g.reply_cursor_seeded = true;
            g.last_reply_key = Some(key);
            return Vec::new();
        }
        if g.last_reply_key.as_deref() == Some(key.as_str())
            || g.turn_start_reply_key.as_deref() == Some(key.as_str())
        {
            return Vec::new();
        }
        g.last_reply_key = Some(key);
        Self::prune_and_filter_announced(&mut g, sents)
    }

    pub fn filter_new_bubbles(&self, bubbles: Vec<String>) -> Vec<String> {
        let mut g = self.lock_inner();
        Self::prune_and_filter_announced(&mut g, bubbles)
    }

    pub fn mark_reply_announced(
        &self,
        transcript_path: Option<&str>,
        require_new_this_turn: bool,
    ) -> Vec<String> {
        let Some((key, sents)) = extract_latest_reply_info(transcript_path, 3, 96, 240.0, true) else {
            return Vec::new();
        };
        let mut g = self.lock_inner();
        if require_new_this_turn && g.turn_start_reply_key.as_deref() == Some(key.as_str()) {
            return Vec::new();
        }
        g.reply_cursor_seeded = true;
        g.last_reply_key = Some(key);
        let _ = Self::prune_and_filter_announced(&mut g, sents.clone());
        sents
    }

    /// Handle a completed text-only final reply detected by either the Antigravity
    /// `transcript.jsonl` watcher or the Codex `rollout-*.jsonl` watcher.
    /// Always finishes with `done -> idle` unless a `Stop` hook or final UIA sequence is already active.
    pub fn on_watcher_final_reply(
        self: &Arc<Self>,
        reply_key: String,
        sentences: Vec<String>,
        transcript_path: Option<String>,
    ) {
        self.on_watcher_final_reply_from("watcher", reply_key, sentences, transcript_path);
    }

    pub fn on_watcher_final_reply_from(
        self: &Arc<Self>,
        watcher_source: &str,
        reply_key: String,
        sentences: Vec<String>,
        transcript_path: Option<String>,
    ) {
        let kind = AgentKind::from_source(watcher_source);
        let stop_src = if kind == AgentKind::Codex {
            "codex:hook:Stop"
        } else {
            "hook:Stop"
        };

        // Check arbitration atomically BEFORE mutating turn flags, last_reply_key, or announced_heads
        let (already_finishing, cur_state, cur_source, fresh_final) = {
            let mut g = self.lock_inner();
            let now = now_secs();
            let incoming_preview_state = if !sentences.is_empty() {
                "responding"
            } else {
                "done"
            };
            if Self::should_ignore_for_arbitration(&g, watcher_source, incoming_preview_state, now) {
                return;
            }
            if g.turn_start_reply_key.as_deref() == Some(reply_key.as_str()) {
                return;
            }
            let already_same_key = g.last_reply_key.as_deref() == Some(reply_key.as_str());
            if already_same_key && !is_active_agent_state(&g.current.state) {
                return;
            }
            if kind == AgentKind::Antigravity {
                g.turn_active = false;
            } else if kind == AgentKind::Codex {
                g.codex_turn_active_until = 0.0;
            }
            g.reply_cursor_seeded = true;
            g.last_reply_key = Some(reply_key);
            let fresh = if already_same_key {
                Vec::new()
            } else {
                Self::prune_and_filter_announced(&mut g, sentences)
            };
            let fin = (g.current.state == "done" && AgentKind::from_source(&g.current.source) == kind)
                || (g.current.state == "responding"
                    && (g.current.source == stop_src
                        || (g.current.source == watcher_source && g.current.detail == "replying")
                        || (kind == AgentKind::Antigravity
                            && g.current.source == "uia-stream"
                            && g.current.detail == "replying")));
            (fin, g.current.state.clone(), g.current.source.clone(), fresh)
        };

        if already_finishing {
            if !fresh_final.is_empty() {
                let _ = self.enrich_active_responding(fresh_final);
            }
            return;
        }

        let make_finish_tail = || {
            vec![
                SeqStep {
                    state: "done".to_string(),
                    duration: 3.8,
                    min_duration: 3.8,
                    detail: "done".to_string(),
                    camera: None,
                    bubble: String::new(),
                    bubbles: Vec::new(),
                    extract_bubble: false,
                },
                SeqStep {
                    state: "idle".to_string(),
                    duration: 0.0,
                    min_duration: 0.0,
                    detail: String::new(),
                    camera: None,
                    bubble: String::new(),
                    bubbles: Vec::new(),
                    extract_bubble: false,
                },
            ]
        };

        if !fresh_final.is_empty() {
            if cur_source == stop_src && self.enrich_active_responding(fresh_final.clone()) {
                return;
            }
            let mut steps = vec![SeqStep {
                state: "responding".to_string(),
                duration: 2.0,
                min_duration: 1.4,
                detail: "replying".to_string(),
                camera: None,
                bubble: String::new(),
                bubbles: fresh_final,
                extract_bubble: false,
            }];
            steps.extend(make_finish_tail());
            let _ = self.set_sequence(steps, watcher_source, "replying", transcript_path);
        } else if (cur_state == "responding" || cur_state == "working" || cur_state == "thinking")
            && AgentKind::from_source(&cur_source) == kind
        {
            let mut steps = Vec::new();
            if cur_state == "responding" {
                steps.push(SeqStep {
                    state: "responding".to_string(),
                    duration: 0.9,
                    min_duration: 0.9,
                    detail: "replying".to_string(),
                    camera: None,
                    bubble: String::new(),
                    bubbles: Vec::new(),
                    extract_bubble: false,
                });
            }
            steps.extend(make_finish_tail());
            let _ = self.set_sequence(steps, watcher_source, "done", transcript_path);
        }
    }

    pub fn is_preserving_recent_tool_error_for(&self, kind: AgentKind) -> bool {
        let g = self.lock_inner();
        g.current.state == "error"
            && AgentKind::from_source(&g.current.source) == kind
            && matches!(
                g.current.source.as_str(),
                "hook:PostToolUse" | "watcher" | "codex:hook:PostToolUse" | "codex:watcher"
            )
            && (now_secs() - g.current.updated_at) < 2.2
    }

    pub fn enrich_active_responding(&self, bubbles: Vec<String>) -> bool {
        let clean: Vec<String> = bubbles
            .into_iter()
            .map(|b| truncate_chars(b.trim(), 140))
            .filter(|b| !b.is_empty())
            .take(3)
            .collect();
        if clean.is_empty() {
            return false;
        }
        let snap = {
            let mut g = self.lock_inner();
            if g.current.state != "responding" || !g.current.bubbles.is_empty() {
                return false;
            }
            let src = g.current.source.clone();
            let det = g.current.detail.clone();
            let cam = g.current.camera.clone();
            let first = clean[0].clone();
            self.apply_locked(&mut g, "responding", &src, &det, cam, &first, clean)
        };
        self.emit_snapshot(&snap);
        true
    }

    fn resolve_step_bubbles(
        &self,
        step: &SeqStep,
        transcript_path: Option<&str>,
        require_fresh: bool,
    ) -> Vec<String> {
        if !step.bubbles.is_empty() {
            return step
                .bubbles
                .iter()
                .map(|b| truncate_chars(b.trim(), 140))
                .filter(|b| !b.is_empty())
                .take(3)
                .collect();
        }
        let b = truncate_chars(step.bubble.trim(), 140);
        if !b.is_empty() {
            return vec![b];
        }
        if step.extract_bubble {
            return self.mark_reply_announced(transcript_path, require_fresh);
        }
        Vec::new()
    }

    pub fn set_sequence(
        self: &Arc<Self>,
        steps: Vec<SeqStep>,
        source: &str,
        detail: &str,
        transcript_path: Option<String>,
    ) -> Result<WidgetStateSnapshot, String> {
        if steps.is_empty() {
            return Err("Sequence must contain at least one step".to_string());
        }
        for s in &steps {
            if !is_valid_state(&s.state) {
                return Err(format!("Invalid state in sequence: {}", s.state));
            }
        }

        let (gen, uia_already_streamed, uia_elapsed, uia_cached_bubbles) = {
            let mut g = self.lock_inner();
            let now = now_secs();
            if Self::should_ignore_for_arbitration(&g, source, &steps[0].state, now) {
                return Ok(g.current.clone());
            }
            g.timer_gen = g.timer_gen.wrapping_add(1);
            let elapsed = if g.uia_stream_active_this_turn && g.uia_stream_started_at > 0.0 {
                (now - g.uia_stream_started_at).max(0.0)
            } else {
                0.0
            };
            let was_streamed = g.uia_stream_active_this_turn;
            let cached = g.uia_stream_bubbles.clone();
            if source == "hook:Stop" {
                g.uia_stream_active_this_turn = false;
                g.uia_stream_started_at = 0.0;
                g.uia_stream_bubbles.clear();
            }
            (g.timer_gen, was_streamed, elapsed, cached)
        };

        let first = &steps[0];
        let first_need_extract =
            first.extract_bubble && first.bubble.is_empty() && first.bubbles.is_empty();
        let mut first_bubbles =
            self.resolve_step_bubbles(first, transcript_path.as_deref(), first_need_extract);
        if first_bubbles.is_empty() && first_need_extract && !uia_cached_bubbles.is_empty() {
            first_bubbles = uia_cached_bubbles.clone();
        }
        let first_b = first_bubbles.first().cloned().unwrap_or_default();
        let first_detail = if first.detail.is_empty() {
            detail
        } else {
            &first.detail
        };
        let Some(first_payload) = self.apply_if_gen_and_broadcast(
            gen,
            None,
            &first.state,
            source,
            first_detail,
            first.camera.clone(),
            &first_b,
            first_bubbles.clone(),
        ) else {
            return Ok(self.snapshot());
        };

        if steps.len() > 1 || (first_need_extract && first_bubbles.is_empty()) {
            let hub = Arc::clone(self);
            let src = source.to_string();
            let stop_fast_finish =
                source == "hook:Stop" && uia_already_streamed && uia_elapsed >= 0.4;
            self.spawn_task(async move {
                let mut cur_first_bubbles = first_bubbles;
                for (idx, step) in steps.iter().enumerate() {
                    let mut dur = sanitize_duration_sec(step.duration);
                    let step_bubbles = if idx == 0 {
                        cur_first_bubbles.clone()
                    } else {
                        hub.resolve_step_bubbles(step, transcript_path.as_deref(), false)
                    };

                    if idx > 0 {
                        let b0 = step_bubbles.first().cloned().unwrap_or_default();
                        if hub
                            .apply_if_gen_and_broadcast(
                                gen,
                                None,
                                &step.state,
                                &src,
                                &step.detail,
                                step.camera.clone(),
                                &b0,
                                step_bubbles.clone(),
                            )
                            .is_none()
                        {
                            return;
                        }
                    }

                    if step.state == "responding" && dur > 0.0 {
                        if idx == 0 && stop_fast_finish {
                            // Live UIA streaming already played `responding` & bubbles in real time;
                            // transition briskly into `done` (bubbles stay readable independently).
                            dur = if step_bubbles.len() > uia_cached_bubbles.len() {
                                1.2
                            } else {
                                0.7
                            };
                        } else {
                            let min_dur = sanitize_duration_sec(step.min_duration).max(dur);
                            if step_bubbles.len() >= 2 {
                                dur = dur.max(min_dur + 0.35 * (step_bubbles.len() - 1) as f64);
                            } else {
                                dur = dur.max(min_dur);
                            }
                        }
                    }

                    if idx < steps.len() - 1 && dur > 0.0 {
                        let start_t = tokio::time::Instant::now();
                        let mut end = start_t + Duration::from_secs_f64(dur);
                        let retry_deadline = start_t + Duration::from_millis(1400);
                        let mut next_retry = start_t + Duration::from_millis(160);
                        let mut waiting_for_bubble =
                            idx == 0 && first_need_extract && cur_first_bubbles.is_empty();

                        loop {
                            let now_inst = tokio::time::Instant::now();
                            if now_inst >= end {
                                break;
                            }
                            let still_valid = {
                                let g = hub.lock_inner();
                                g.timer_gen == gen
                            };
                            if !still_valid {
                                return;
                            }
                            if !waiting_for_bubble {
                                tokio::time::sleep_until(end).await;
                                break;
                            }
                            let wake_at = next_retry.min(end);
                            if wake_at > now_inst {
                                tokio::time::sleep_until(wake_at).await;
                            }
                            let still_valid = {
                                let g = hub.lock_inner();
                                g.timer_gen == gen
                            };
                            if !still_valid {
                                return;
                            }
                            let after_wake = tokio::time::Instant::now();
                            if after_wake >= next_retry {
                                next_retry = after_wake + Duration::from_millis(180);
                                let hub_bg = Arc::clone(&hub);
                                let tp_bg = transcript_path.clone();
                                let fresh = tokio::task::spawn_blocking(move || {
                                    hub_bg.mark_reply_announced(tp_bg.as_deref(), true)
                                })
                                .await
                                .unwrap_or_default();
                                if !fresh.is_empty() {
                                    cur_first_bubbles = fresh.clone();
                                    waiting_for_bubble = false;
                                    hub.enrich_active_responding(fresh);
                                    end = end.max(tokio::time::Instant::now() + Duration::from_millis(1500));
                                } else if after_wake >= retry_deadline {
                                    waiting_for_bubble = false;
                                }
                            }
                        }
                    }
                }
            });
        }

        Ok(first_payload)
    }

    pub fn handle_post_json(self: &Arc<Self>, data: &Value) -> Result<WidgetStateSnapshot, String> {
        let has_sequence = data.get("sequence").and_then(|v| v.as_array()).is_some();
        let has_state = data.get("state").and_then(|v| v.as_str()).is_some();
        if !has_sequence && !has_state {
            return Err("Missing 'state' or 'sequence'".to_string());
        }

        let source = data.get("source").and_then(|v| v.as_str()).unwrap_or("api");
        let detail = data.get("detail").and_then(|v| v.as_str()).unwrap_or("");
        let incoming_kind = AgentKind::from_source(source);
        let transcript_path = data
            .get("transcriptPath")
            .or_else(|| data.get("transcript_path"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());

        // Guard out-of-order async Codex PreToolUse/PostToolUse hooks from clobbering `waiting`
        // or a just-finished `Stop`/`FinalReply` turn.
        if matches!(source, "codex:hook:PreToolUse" | "codex:hook:PostToolUse") {
            let incoming_is_err = data
                .get("state")
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case("error"))
                .unwrap_or(false);
            if !incoming_is_err {
                let g = self.lock_inner();
                let cur_kind = AgentKind::from_source(&g.current.source);
                let age = now_secs() - g.current.updated_at;
                if cur_kind == AgentKind::Codex
                    && (g.current.state == "waiting"
                        || (matches!(g.current.state.as_str(), "responding" | "done" | "idle")
                            && matches!(g.current.source.as_str(), "codex:hook:Stop" | "codex:watcher")
                            && age < 2.0))
                {
                    return Ok(g.current.clone());
                }
            }
        }

        if transcript_path.is_some() {
            self.set_active_transcript_hint(transcript_path.as_deref());
        }

        let sync_cursor = data
            .get("syncReplyCursor")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let pre_inv_new_turn = source == "hook:PreInvocation"
            && (sync_cursor || !self.uia_watch_status().active);
        if sync_cursor || pre_inv_new_turn {
            self.sync_turn_cursor(transcript_path.as_deref());
        }

        // Scope the Windows UIA stream watcher strictly to active Antigravity turns;
        // Codex turns use Codex hooks + rollout watcher without waking Antigravity UIA.
        if source == "hook:PreInvocation" {
            self.mark_turn_activity(pre_inv_new_turn, !pre_inv_new_turn);
            // Let a just-emitted `PostToolUse` error alert finish its brief 2.5s flash
            // (whose TTL decays cleanly into `thinking`) instead of erasing it after ~10ms.
            if self.is_preserving_recent_tool_error_for(incoming_kind) {
                return Ok(self.snapshot());
            }
        } else if source == "hook:PostToolUse" {
            self.mark_turn_activity(false, true);
        } else if source == "hook:Stop" || source == "hook:SessionStart" {
            self.mark_turn_ended();
        } else if matches!(
            source,
            "codex:hook:UserPromptSubmit"
                | "codex:hook:PreToolUse"
                | "codex:hook:PermissionRequest"
                | "codex:hook:PostToolUse"
        ) {
            self.mark_codex_turn_activity(true);
            if !matches!(
                source,
                "codex:hook:PostToolUse" | "codex:hook:PermissionRequest" | "codex:hook:UserPromptSubmit"
            ) && self.is_preserving_recent_tool_error_for(incoming_kind)
            {
                return Ok(self.snapshot());
            }
        } else if matches!(
            source,
            "codex:hook:Stop" | "codex:hook:SessionStart" | "codex:hook:SessionEnd" | "codex:hook:Interrupt"
        ) {
            self.mark_codex_turn_activity(false);
        }

        let inline_reply = data
            .get("replyText")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .unwrap_or("");
        let inline_sents = if !inline_reply.is_empty() {
            extract_reply_sentences(inline_reply, 3, 96)
        } else {
            Vec::new()
        };

        if let Some(seq_arr) = data.get("sequence").and_then(|v| v.as_array()) {
            let mut steps = Vec::new();
            for item in seq_arr {
                let state = item.get("state").and_then(|v| v.as_str()).unwrap_or("idle").to_string();
                let duration = item.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let min_duration = item.get("minDuration").and_then(|v| v.as_f64()).unwrap_or(duration);
                let s_detail = item.get("detail").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let camera = item.get("camera").and_then(|v| v.as_str()).map(|s| s.to_string());
                let bubble = item.get("bubble").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let mut bubbles: Vec<String> = item
                    .get("bubbles")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let extract_bubble = item
                    .get("extractBubble")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if extract_bubble && bubble.is_empty() && bubbles.is_empty() && !inline_sents.is_empty() {
                    bubbles = inline_sents.clone();
                }
                steps.push(SeqStep {
                    state,
                    duration,
                    min_duration,
                    detail: s_detail,
                    camera,
                    bubble,
                    bubbles,
                    extract_bubble,
                });
            }
            return self.set_sequence(steps, source, detail, transcript_path);
        }

        let mut state = data
            .get("state")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .ok_or_else(|| "Missing 'state' or 'sequence'".to_string())?;
        let mut bubble = data
            .get("bubble")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut bubbles: Vec<String> = data
            .get("bubbles")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let camera = data.get("camera").and_then(|v| v.as_str()).map(|s| s.to_string());
        let ttl = sanitize_ttl(data.get("ttl").and_then(|v| v.as_f64()));
        let next_state = data
            .get("nextState")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "idle".to_string());

        if data.get("onlyIfNewReply").and_then(|v| v.as_bool()).unwrap_or(false) {
            let fresh = if !inline_sents.is_empty() {
                inline_sents
            } else {
                self.consume_new_reply(transcript_path.as_deref())
            };
            if !fresh.is_empty() {
                bubbles = fresh;
                bubble = bubbles[0].clone();
            } else if let Some(fb) = data.get("fallbackState").and_then(|v| v.as_str()) {
                if is_valid_state(fb) {
                    // Do not let `PostInvocation`'s fallback clobber an active `waiting` prompt
                    // or a recent `PostToolUse` error alert before its 2.5s TTL expires.
                    if fb == "working" {
                        let preserve = {
                            let g = self.lock_inner();
                            g.current.state == "waiting"
                                || (g.current.state == "error"
                                    && g.current.source == "hook:PostToolUse"
                                    && (now_secs() - g.current.updated_at) < 2.5)
                        };
                        if preserve {
                            return Ok(self.snapshot());
                        }
                    }
                    state = fb.to_string();
                } else {
                    return Ok(self.snapshot());
                }
            } else {
                return Ok(self.snapshot());
            }
        } else if data.get("extractBubble").and_then(|v| v.as_bool()).unwrap_or(false)
            && bubble.is_empty()
            && bubbles.is_empty()
        {
            let fresh = if !inline_sents.is_empty() {
                inline_sents
            } else {
                self.mark_reply_announced(transcript_path.as_deref(), false)
            };
            if !fresh.is_empty() {
                bubbles = fresh;
                bubble = bubbles[0].clone();
            }
        }

        self.set_state(&state, source, detail, camera, ttl, &next_state, &bubble, bubbles)
    }
}

fn pick_tool_name(tool_calls: &[Value]) -> String {
    let mut names: Vec<String> = Vec::new();
    for tc in tool_calls {
        if let Some(n) = tc.get("name").and_then(|v| v.as_str()) {
            names.push(n.to_string());
        }
    }
    for n in &names {
        if n != "update_focus" && n != "update_steps" {
            return n.clone();
        }
    }
    names.into_iter().next().unwrap_or_else(|| "tool".to_string())
}

fn build_reply_key(path: &Path, obj: &Value, first_sentence: &str) -> String {
    let norm_path = normalize_transcript_key_path(path);
    let step_idx = obj.get("step_index").map(|v| v.to_string()).unwrap_or_default();
    let created_at = obj.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
    let head: String = first_sentence.chars().take(28).collect();
    format!("{norm_path}#{step_idx}:{created_at}:{head}")
}

#[derive(Debug, Clone)]
enum TranscriptEvent {
    UserPrompt {
        sig: String,
    },
    SystemWake {
        sig: String,
    },
    PlannerStep {
        obj: Value,
        all_tools_done: bool,
        sig: String,
    },
    ToolError {
        detail: String,
        sig: String,
    },
    ToolRunningKeepalive {
        sig: String,
    },
    AllToolsDone {
        mid_reply_key: Option<String>,
        sig: String,
    },
}

impl TranscriptEvent {
    fn sig(&self) -> &str {
        match self {
            TranscriptEvent::UserPrompt { sig }
            | TranscriptEvent::SystemWake { sig }
            | TranscriptEvent::PlannerStep { sig, .. }
            | TranscriptEvent::ToolError { sig, .. }
            | TranscriptEvent::ToolRunningKeepalive { sig }
            | TranscriptEvent::AllToolsDone { sig, .. } => sig.as_str(),
        }
    }
}

fn is_finished_agy_tool_status(status: &str) -> bool {
    matches!(
        status,
        "DONE" | "ERROR" | "FAILED" | "CANCELED" | "CANCELLED"
    )
}

fn is_error_agy_tool_status(status: &str) -> bool {
    matches!(status, "ERROR" | "FAILED")
}

#[cfg(test)]
fn parse_latest_transcript_event_from_raw(raw: &str) -> Option<TranscriptEvent> {
    let mut done_tool_results: usize = 0;

    for line in raw.lines().rev() {
        let ln = line.trim();
        if ln.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(ln) else {
            continue;
        };
        let typ = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let src = obj.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let step_idx = obj.get("step_index").map(|v| v.to_string()).unwrap_or_default();
        let created_at = obj.get("created_at").and_then(|v| v.as_str()).unwrap_or("");

        // Brand-new user message before any model response -> agent is now thinking
        if typ == "USER_INPUT" || src == "USER_EXPLICIT" {
            return Some(TranscriptEvent::UserPrompt {
                sig: format!("user|{step_idx}|{created_at}"),
            });
        }

        // Background task / wakeup system message -> agent is thinking about the result
        if typ == "SYSTEM_MESSAGE" && done_tool_results == 0 {
            let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if !content.contains("was canceled") {
                return Some(TranscriptEvent::SystemWake {
                    sig: format!("sys|{step_idx}|{created_at}"),
                });
            }
            continue;
        }

        // Count completed (DONE / ERROR / CANCELED) tool results written AFTER the latest PLANNER_RESPONSE
        if typ == "GENERIC" || typ == "TOOL_RESULT" {
            if is_finished_agy_tool_status(status) {
                if done_tool_results == 0 && is_error_agy_tool_status(status) {
                    return Some(TranscriptEvent::ToolError {
                        detail: "tool error".to_string(),
                        sig: format!("err|{step_idx}|{created_at}"),
                    });
                }
                done_tool_results += 1;
            }
            continue;
        }

        if typ == "PLANNER_RESPONSE" {
            let tc_count = obj
                .get("tool_calls")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let all_tools_done = tc_count > 0 && done_tool_results >= tc_count;
            let base = step_signature(&obj);
            let phase = if tc_count == 0 {
                "reply"
            } else if all_tools_done {
                "done"
            } else {
                "run"
            };
            return Some(TranscriptEvent::PlannerStep {
                obj,
                all_tools_done,
                sig: format!("plan|{phase}|{base}"),
            });
        }
    }
    None
}

#[cfg(test)]
fn read_latest_transcript_event(path: &Path) -> Option<TranscriptEvent> {
    const FAST_TAIL_BYTES: u64 = 16_384;
    const FULL_TAIL_BYTES: u64 = 524_288;
    let (fast_raw, total_len) = read_tail_utf8_with_len(path, FAST_TAIL_BYTES)?;
    if let Some(ev) = parse_latest_transcript_event_from_raw(&fast_raw) {
        return Some(ev);
    }
    if total_len <= FAST_TAIL_BYTES {
        return None;
    }
    let (full_raw, _) = read_tail_utf8_with_len(path, FULL_TAIL_BYTES)?;
    parse_latest_transcript_event_from_raw(&full_raw)
}

/// Chronological incremental parser for newly appended Antigravity `transcript.jsonl` lines.
/// Tracks `pending_tools` across poll ticks so multi-tool batches, `ERROR`/`RUNNING` statuses,
/// and fast `<350ms` bursts never drop milestones or leave stale `working` states.
fn parse_agy_delta_chunk(
    path: &Path,
    chunk: &str,
    pending_tools: &mut usize,
) -> Option<TranscriptEvent> {
    let mut user_prompt: Option<TranscriptEvent> = None;
    let mut system_wake: Option<TranscriptEvent> = None;
    let mut final_reply: Option<TranscriptEvent> = None;
    let mut waiting_step: Option<TranscriptEvent> = None;
    let mut tool_error: Option<TranscriptEvent> = None;
    let mut running_step: Option<TranscriptEvent> = None;
    let mut all_done_step: Option<TranscriptEvent> = None;
    let mut running_keepalive: Option<TranscriptEvent> = None;
    let mut last_mid_reply_key: Option<String> = None;

    for line in chunk.lines() {
        let ln = line.trim();
        if ln.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(ln) else {
            continue;
        };
        let typ = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let src = obj.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let step_idx = obj.get("step_index").map(|v| v.to_string()).unwrap_or_default();
        let created_at = obj.get("created_at").and_then(|v| v.as_str()).unwrap_or("");

        if typ == "USER_INPUT" || src == "USER_EXPLICIT" {
            *pending_tools = 0;
            system_wake = None;
            final_reply = None;
            waiting_step = None;
            tool_error = None;
            running_step = None;
            all_done_step = None;
            running_keepalive = None;
            last_mid_reply_key = None;
            user_prompt = Some(TranscriptEvent::UserPrompt {
                sig: format!("user|{step_idx}|{created_at}"),
            });
            continue;
        }

        if typ == "SYSTEM_MESSAGE" {
            let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if !content.contains("was canceled") {
                system_wake = Some(TranscriptEvent::SystemWake {
                    sig: format!("sys|{step_idx}|{created_at}"),
                });
            }
            continue;
        }

        if typ == "PLANNER_RESPONSE" {
            if status.eq_ignore_ascii_case("CANCELED") {
                continue;
            }
            tool_error = None;
            all_done_step = None;
            waiting_step = None;
            running_step = None;
            final_reply = None;
            running_keepalive = None;
            last_mid_reply_key = None;

            let tool_calls = obj.get("tool_calls").and_then(|v| v.as_array());
            let tc_count = tool_calls.map(|a| a.len()).unwrap_or(0);
            let base = step_signature(&obj);

            if tc_count == 0 {
                *pending_tools = 0;
                let content = obj
                    .get("content")
                    .or_else(|| obj.get("response"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !content.trim().is_empty() && !content.trim_start().starts_with("Created At:") {
                    final_reply = Some(TranscriptEvent::PlannerStep {
                        obj,
                        all_tools_done: false,
                        sig: format!("plan|reply|{base}"),
                    });
                }
            } else {
                *pending_tools = tc_count;
                let content = obj
                    .get("content")
                    .or_else(|| obj.get("response"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !content.trim().is_empty() && !content.trim_start().starts_with("Created At:") {
                    if let Some(first) = extract_reply_sentences(content, 1, 96).into_iter().next() {
                        last_mid_reply_key = Some(build_reply_key(path, &obj, &first));
                    }
                }
                let tname = pick_tool_name(tool_calls.unwrap());
                let ev = TranscriptEvent::PlannerStep {
                    obj,
                    all_tools_done: false,
                    sig: format!("plan|run|{base}"),
                };
                if tname == "ask_question" || tname == "request_review" {
                    waiting_step = Some(ev);
                } else {
                    running_step = Some(ev);
                }
            }
            continue;
        }

        if typ == "GENERIC" || typ == "TOOL_RESULT" {
            if status == "RUNNING" {
                if *pending_tools == 0 {
                    *pending_tools = 1;
                }
                running_keepalive = Some(TranscriptEvent::ToolRunningKeepalive {
                    sig: format!("running|{step_idx}|{created_at}"),
                });
                continue;
            }
            if is_finished_agy_tool_status(status) {
                *pending_tools = pending_tools.saturating_sub(1);
                if *pending_tools == 0 {
                    waiting_step = None;
                    running_step = None;
                    running_keepalive = None;
                }
                if is_error_agy_tool_status(status) {
                    tool_error = Some(TranscriptEvent::ToolError {
                        detail: "tool error".to_string(),
                        sig: format!("err|{step_idx}|{created_at}"),
                    });
                } else if *pending_tools == 0 {
                    all_done_step = Some(TranscriptEvent::AllToolsDone {
                        mid_reply_key: last_mid_reply_key.clone(),
                        sig: format!("alldone|{step_idx}|{created_at}"),
                    });
                }
            }
        }
    }

    final_reply
        .or(waiting_step)
        .or(tool_error)
        .or(running_step)
        .or(all_done_step)
        .or(running_keepalive)
        .or(system_wake)
        .or(user_prompt)
}

#[cfg(test)]
fn read_latest_planner_step(path: &Path) -> Option<Value> {
    match read_latest_transcript_event(path) {
        Some(TranscriptEvent::PlannerStep { obj, .. }) => Some(obj),
        _ => None,
    }
}

fn step_signature(obj: &Value) -> String {
    let step_idx = obj.get("step_index").map(|v| v.to_string()).unwrap_or_default();
    let created_at = obj.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
    let raw_content: String = obj
        .get("content")
        .or_else(|| obj.get("response"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(40)
        .collect();
    let tc_count = obj
        .get("tool_calls")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    format!("{step_idx}|{created_at}|{tc_count}|{raw_content}")
}

struct TranscriptPollResult {
    mtimes: HashMap<PathBuf, f64>,
    offsets: HashMap<PathBuf, u64>,
    pending_tools: HashMap<PathBuf, usize>,
    seen_keys: HashMap<PathBuf, String>,
    hot_paths: Vec<PathBuf>,
    initial_seeded: bool,
    did_full_scan: bool,
    events: Vec<(PathBuf, TranscriptEvent)>,
}

fn poll_transcripts_tiered(
    root: &Path,
    mut mtimes: HashMap<PathBuf, f64>,
    mut offsets: HashMap<PathBuf, u64>,
    mut pending_tools: HashMap<PathBuf, usize>,
    mut seen_keys: HashMap<PathBuf, String>,
    mut hot_paths: Vec<PathBuf>,
    hint: Option<PathBuf>,
    initial_seeded: bool,
    do_full_scan: bool,
) -> TranscriptPollResult {
    const HOT_WINDOW_SEC: f64 = 600.0; // Keep recently active conversations (10 min) on fast cadence
    const ALWAYS_HOT_TOP_N: usize = 6;
    const FULL_SCAN_LIVE_CHECK_TOP_N: usize = 30;

    if !root.is_dir() {
        return TranscriptPollResult {
            mtimes,
            offsets,
            pending_tools,
            seen_keys,
            hot_paths,
            initial_seeded,
            did_full_scan: do_full_scan || !initial_seeded,
            events: Vec::new(),
        };
    }

    let now = now_secs();
    // Canonicalize hint to compact `transcript.jsonl` when available so `transcript.jsonl` and
    // `transcript_full.jsonl` are NEVER dual-watched for the same conversation.
    let active_hint = hint
        .map(|h| prefer_compact_transcript_path(&h))
        .filter(|h| h.is_file());
    if let Some(ref h) = active_hint {
        let h_key = normalize_transcript_key_path(h);
        if !hot_paths.iter().any(|p| normalize_transcript_key_path(p) == h_key) {
            hot_paths.push(h.clone());
        }
    }

    let is_full = !initial_seeded || do_full_scan;
    let raw_scan: Vec<PathBuf> = if is_full {
        find_transcript_files(root)
    } else {
        hot_paths.clone()
    };

    // Deduplicate scan list by canonical conversation log key (preferring compact `transcript.jsonl`)
    let mut scan_list: Vec<PathBuf> = Vec::with_capacity(raw_scan.len() + 1);
    let mut seen_norm_keys: HashSet<String> = HashSet::with_capacity(raw_scan.len() + 1);
    for p in raw_scan {
        let p = prefer_compact_transcript_path(&p);
        let k = normalize_transcript_key_path(&p);
        if seen_norm_keys.insert(k) {
            scan_list.push(p);
        }
    }
    if let Some(ref h) = active_hint {
        let k = normalize_transcript_key_path(h);
        if seen_norm_keys.insert(k) {
            scan_list.push(h.clone());
        }
    }

    let live_set: Option<HashSet<PathBuf>> = if is_full {
        Some(scan_list.iter().cloned().collect())
    } else {
        None
    };

    let mut events = Vec::new();
    let mut refreshed_hot: Vec<PathBuf> = Vec::new();
    if let Some(ref h) = active_hint {
        refreshed_hot.push(h.clone());
    }

    for (idx, path) in scan_list.into_iter().enumerate() {
        let Ok(meta) = fs::metadata(&path) else { continue };
        let Ok(mt_sys) = meta.modified() else { continue };
        let Ok(mt_dur) = mt_sys.duration_since(UNIX_EPOCH) else { continue };
        let mt = mt_dur.as_secs_f64();

        let prev_mt = mtimes.get(&path).copied();
        let prev_off = offsets.get(&path).copied();
        let is_top_hot = is_full && idx < ALWAYS_HOT_TOP_N;
        let is_top_live = is_full && idx < FULL_SCAN_LIVE_CHECK_TOP_N;
        let is_already_hot =
            hot_paths.iter().any(|p| p == &path) || active_hint.as_ref() == Some(&path);
        let is_recent_activity = (now - mt) <= HOT_WINDOW_SEC
            || prev_mt.map(|pm| (now - pm) <= HOT_WINDOW_SEC).unwrap_or(false);

        if is_full
            && (is_top_hot || is_recent_activity)
            && !refreshed_hot.iter().any(|p| p == &path)
        {
            refreshed_hot.push(path.clone());
        }

        if prev_off.is_none() && !initial_seeded {
            // Seed baseline open-handle byte offset for ALL existing files so cached NTFS `meta.len()`
            // on open handles outside the top-30 list never replays historical turns as fresh deltas.
            let init_len = live_file_len(&path).unwrap_or_else(|| meta.len());
            mtimes.insert(path.clone(), if is_top_hot { now } else { mt });
            offsets.insert(path, init_len);
            continue;
        }

        // Open-handle live byte-length check + incremental delta read (immune to cached NTFS `mtime`)
        let need_live_check = prev_off.is_none()
            || is_already_hot
            || is_top_live
            || is_recent_activity
            || prev_mt.map(|pm| mt > pm + 0.005).unwrap_or(true)
            || prev_off.map(|po| meta.len() != po).unwrap_or(true);
        if !need_live_check {
            continue;
        }
        let (chunk, next_off) = match read_appended_if_grown(&path, prev_off, 524_288) {
            Some(AppendRead::Appended(c, o)) => (c, o),
            _ => continue,
        };
        offsets.insert(path.clone(), next_off);
        mtimes.insert(path.clone(), now.max(mt));
        if !hot_paths.iter().any(|p| p == &path) {
            hot_paths.push(path.clone());
        }
        if is_full && !refreshed_hot.iter().any(|p| p == &path) {
            refreshed_hot.push(path.clone());
        }

        if chunk.trim().is_empty() {
            continue;
        }
        let pending = pending_tools.entry(path.clone()).or_insert(0);
        let Some(ev) = parse_agy_delta_chunk(&path, &chunk, pending) else {
            continue;
        };
        let sig = ev.sig().to_string();
        if seen_keys.get(&path).map(|s| s.as_str()) == Some(sig.as_str()) {
            continue;
        }
        seen_keys.insert(path.clone(), sig);
        events.push((path, ev));
    }

    if let Some(ref live) = live_set {
        mtimes.retain(|p, _| live.contains(p));
        offsets.retain(|p, _| live.contains(p));
        pending_tools.retain(|p, _| live.contains(p));
        seen_keys.retain(|p, _| live.contains(p));
    }

    if is_full {
        hot_paths = refreshed_hot;
    } else {
        hot_paths.retain(|p| {
            active_hint.as_ref() == Some(p)
                || mtimes
                    .get(p)
                    .map(|&mt| (now - mt) <= HOT_WINDOW_SEC)
                    .unwrap_or(true)
        });
    }

    TranscriptPollResult {
        mtimes,
        offsets,
        pending_tools,
        seen_keys,
        hot_paths,
        initial_seeded: true,
        did_full_scan: is_full,
        events,
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
enum CodexEvent {
    UserPrompt {
        sig: String,
    },
    Thinking {
        detail: String,
        sig: String,
    },
    Commentary {
        reply_key: String,
        text: String,
        sig: String,
    },
    ToolRunning {
        tool_name: String,
        sig: String,
    },
    WaitingInput {
        tool_name: String,
        question: Option<String>,
        sig: String,
    },
    ToolError {
        tool_name: String,
        detail: String,
        sig: String,
    },
    AnalyzingResults {
        tool_name: String,
        sig: String,
    },
    FinalReply {
        reply_key: String,
        text: String,
        sig: String,
    },
    Aborted {
        is_error: bool,
        detail: String,
        sig: String,
    },
}

impl CodexEvent {
    fn sig(&self) -> &str {
        match self {
            CodexEvent::UserPrompt { sig }
            | CodexEvent::Thinking { sig, .. }
            | CodexEvent::Commentary { sig, .. }
            | CodexEvent::ToolRunning { sig, .. }
            | CodexEvent::WaitingInput { sig, .. }
            | CodexEvent::ToolError { sig, .. }
            | CodexEvent::AnalyzingResults { sig, .. }
            | CodexEvent::FinalReply { sig, .. }
            | CodexEvent::Aborted { sig, .. } => sig.as_str(),
        }
    }
}

/// Read true live byte length via an open handle (`GetFileInformationByHandle` on Windows),
/// which reflects flushed append writes even when NTFS directory-entry `mtime` is still cached.
fn live_file_len(path: &Path) -> Option<u64> {
    File::open(path).ok()?.metadata().ok().map(|m| m.len())
}

enum AppendRead {
    Unchanged,
    Appended(String, u64),
}

/// Open the file ONCE, inspect true live byte length via handle metadata (immune to cached NTFS `mtime`),
/// and read newly appended complete newline-terminated UTF-8 lines if the file grew or truncated.
fn read_appended_if_grown(path: &Path, prev_off: Option<u64>, max_bytes: u64) -> Option<AppendRead> {
    let mut f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    if let Some(po) = prev_off {
        if size == po {
            return Some(AppendRead::Unchanged);
        }
    }
    if size == 0 {
        return Some(AppendRead::Appended(String::new(), 0));
    }
    let start_offset = prev_off.unwrap_or(0);
    let effective_start = if size < start_offset { 0 } else { start_offset };
    if size <= effective_start {
        return Some(AppendRead::Appended(String::new(), effective_start));
    }
    let read_from = if size - effective_start > max_bytes {
        size.saturating_sub(max_bytes)
    } else {
        effective_start
    };
    f.seek(SeekFrom::Start(read_from)).ok()?;
    let mut buf = Vec::with_capacity((size - read_from) as usize);
    f.read_to_end(&mut buf).ok()?;

    // Advance offset only through the last complete newline so torn trailing lines wait for the next poll
    let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
        return Some(AppendRead::Appended(String::new(), effective_start));
    };
    let complete_len = last_nl + 1;
    let next_offset = read_from + complete_len as u64;
    let mut slice = &buf[..complete_len];
    // If we jumped into the middle of a large burst, drop the first partial line
    if read_from > effective_start {
        if let Some(first_nl) = slice.iter().position(|&b| b == b'\n') {
            slice = &slice[first_nl + 1..];
        }
    }
    Some(AppendRead::Appended(
        String::from_utf8_lossy(slice).into_owned(),
        next_offset,
    ))
}

fn infer_codex_exec_tool(name: &str, input: Option<&Value>) -> String {
    if name != "exec" {
        return name.to_string();
    }
    if let Some(raw) = input.and_then(|v| v.as_str()) {
        if raw.contains("tools.web__run") {
            return "web__run".to_string();
        }
        if raw.contains("tools.apply_patch") {
            return "apply_patch".to_string();
        }
        if raw.contains("tools.view_image") {
            return "view_image".to_string();
        }
        if raw.contains("Get-Content") || raw.contains("Get-ChildItem") {
            return "read_file".to_string();
        }
        if raw.contains("Select-String") || raw.contains("rg ") {
            return "grep_search".to_string();
        }
        if raw.contains("tools.exec_command") {
            return "exec_command".to_string();
        }
    }
    "exec".to_string()
}

fn extract_codex_question(args_val: Option<&Value>) -> Option<String> {
    let parsed = match args_val {
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok(),
        Some(v) => Some(v.clone()),
        None => None,
    }?;
    let q = parsed
        .get("questions")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|item| item.get("title").or_else(|| item.get("question")))
        .and_then(|v| v.as_str())
        .or_else(|| parsed.get("message").and_then(|v| v.as_str()))
        .or_else(|| parsed.get("justification").and_then(|v| v.as_str()))?;
    extract_reply_sentences(q, 1, 90).into_iter().next()
}

#[cfg(test)]
fn read_latest_codex_event(path: &Path) -> Option<CodexEvent> {
    let raw = read_tail_utf8(path, 262_144)?;
    let norm_path = normalize_transcript_key_path(path);
    let mut completed_call_ids: HashSet<String> = HashSet::new();

    for line in raw.lines().rev() {
        let ln = line.trim();
        if ln.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(ln) else {
            continue;
        };
        let typ = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ts = obj.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
        let ord = obj
            .get("ordinal")
            .map(|v| v.to_string())
            .unwrap_or_default();

        if matches!(typ, "token_usage_record" | "turn_context" | "world_state" | "session_meta") {
            continue;
        }

        if typ == "event_msg" {
            let Some(payload) = obj.get("payload") else { continue };
            let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if matches!(ptype, "token_count" | "thread_settings_applied") {
                continue;
            }
            if matches!(ptype, "task_complete" | "turn_complete" | "turn_completed") {
                let text = payload
                    .get("last_agent_message")
                    .or_else(|| payload.get("last_assistant_message"))
                    .or_else(|| payload.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                let head: String = text.chars().take(28).collect();
                let reply_key = format!("{norm_path}#codex:{turn_id}:{head}");
                return Some(CodexEvent::FinalReply {
                    reply_key,
                    text,
                    sig: format!("codex|complete|{ord}|{turn_id}|{ts}"),
                });
            }
            if matches!(ptype, "turn_aborted" | "task_aborted" | "error") {
                let reason = payload
                    .get("reason")
                    .or_else(|| payload.get("message"))
                    .or_else(|| payload.get("error"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(ptype);
                let lower = reason.to_ascii_lowercase();
                let is_error = ptype == "error"
                    || !(lower.contains("interrupt") || lower.contains("cancel") || lower.contains("abort"));
                return Some(CodexEvent::Aborted {
                    is_error,
                    detail: reason.chars().take(80).collect(),
                    sig: format!("codex|abort|{ord}|{ts}"),
                });
            }
            if ptype == "task_started" || ptype == "user_message" {
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                return Some(CodexEvent::UserPrompt {
                    sig: format!("codex|start|{ord}|{turn_id}|{ts}"),
                });
            }
            if ptype == "item_completed" {
                let Some(item) = payload.get("item") else { continue };
                let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                let item_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                match itype {
                    "UserMessage" => {
                        return Some(CodexEvent::UserPrompt {
                            sig: format!("codex|user|{ord}|{item_id}|{ts}"),
                        });
                    }
                    "Reasoning" => {
                        return Some(CodexEvent::Thinking {
                            detail: "codex reasoning".to_string(),
                            sig: format!("codex|reason|{ord}|{item_id}|{ts}"),
                        });
                    }
                    "AgentMessage" => {
                        let phase = item.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                        let text = extract_codex_content_text(item.get("content"));
                        if text.is_empty() {
                            continue;
                        }
                        let head: String = text.chars().take(28).collect();
                        let reply_key = format!("{norm_path}#codex:{turn_id}:{item_id}:{head}");
                        if phase == "commentary" {
                            return Some(CodexEvent::Commentary {
                                reply_key,
                                text,
                                sig: format!("codex|commentary|{ord}|{item_id}|{ts}"),
                            });
                        }
                        return Some(CodexEvent::FinalReply {
                            reply_key,
                            text,
                            sig: format!("codex|final|{ord}|{item_id}|{ts}"),
                        });
                    }
                    "CommandExecution" | "Extension" | "FileChange" | "McpToolCall" => {
                        let tool_name = match itype {
                            "CommandExecution" => "exec_command".to_string(),
                            "FileChange" => "apply_patch".to_string(),
                            "Extension" => item
                                .get("kind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("extension")
                                .to_string(),
                            _ => item
                                .get("tool")
                                .or_else(|| item.get("name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string(),
                        };
                        let failed = item
                            .get("status")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case("failed") || s.eq_ignore_ascii_case("error"))
                            .unwrap_or(false)
                            || item
                                .get("exit_code")
                                .and_then(|v| v.as_i64())
                                .map(|c| c != 0)
                                .unwrap_or(false);
                        if failed {
                            return Some(CodexEvent::ToolError {
                                detail: format!("{tool_name} error"),
                                tool_name,
                                sig: format!("codex|err|{ord}|{item_id}|{ts}"),
                            });
                        }
                        return Some(CodexEvent::AnalyzingResults {
                            tool_name,
                            sig: format!("codex|tooldone|{ord}|{item_id}|{ts}"),
                        });
                    }
                    _ => continue,
                }
            }
            continue;
        }

        if typ == "response_item" {
            let Some(payload) = obj.get("payload") else { continue };
            let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match ptype {
                "custom_tool_call_output" | "function_call_output" => {
                    if let Some(cid) = payload.get("call_id").and_then(|v| v.as_str()) {
                        completed_call_ids.insert(cid.to_string());
                    }
                    continue;
                }
                "custom_tool_call" | "function_call" => {
                    let raw_name = payload
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool");
                    let tool_name = infer_codex_exec_tool(
                        raw_name,
                        payload.get("input").or_else(|| payload.get("arguments")),
                    );
                    let cid = payload.get("call_id").and_then(|v| v.as_str()).unwrap_or("");
                    if !cid.is_empty() && completed_call_ids.contains(cid) {
                        return Some(CodexEvent::AnalyzingResults {
                            tool_name,
                            sig: format!("codex|calldone|{ord}|{cid}|{ts}"),
                        });
                    }
                    if matches!(
                        tool_name.as_str(),
                        "request_user_input_async" | "message_user" | "request_permissions"
                    ) {
                        let question = extract_codex_question(
                            payload.get("arguments").or_else(|| payload.get("input")),
                        );
                        return Some(CodexEvent::WaitingInput {
                            tool_name,
                            question,
                            sig: format!("codex|wait|{ord}|{cid}|{ts}"),
                        });
                    }
                    return Some(CodexEvent::ToolRunning {
                        tool_name,
                        sig: format!("codex|run|{ord}|{cid}|{ts}"),
                    });
                }
                "reasoning" => {
                    let rid = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    return Some(CodexEvent::Thinking {
                        detail: "codex reasoning".to_string(),
                        sig: format!("codex|reasoning|{ord}|{rid}|{ts}"),
                    });
                }
                "message" => {
                    let role = payload.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let phase = payload.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                    let msg_id = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let text = extract_codex_content_text(payload.get("content"));
                    if text.is_empty() {
                        continue;
                    }
                    if role == "assistant" {
                        let head: String = text.chars().take(28).collect();
                        let reply_key = format!("{norm_path}#codex:{msg_id}:{head}");
                        if phase == "commentary" {
                            return Some(CodexEvent::Commentary {
                                reply_key,
                                text,
                                sig: format!("codex|msg_commentary|{ord}|{msg_id}|{ts}"),
                            });
                        }
                        if phase == "final_answer" || phase == "final" {
                            return Some(CodexEvent::FinalReply {
                                reply_key,
                                text,
                                sig: format!("codex|msg_final|{ord}|{msg_id}|{ts}"),
                            });
                        }
                    } else if role == "user" && !text.trim_start().starts_with("<environment_context>") {
                        return Some(CodexEvent::UserPrompt {
                            sig: format!("codex|msg_user|{ord}|{msg_id}|{ts}"),
                        });
                    }
                }
                _ => continue,
            }
        }
    }
    None
}

fn parse_codex_delta_event(path: &Path, chunk: &str) -> Option<CodexEvent> {
    let norm_path = normalize_transcript_key_path(path);
    let mut final_reply: Option<CodexEvent> = None;
    let mut aborted: Option<CodexEvent> = None;
    let mut waiting: Option<CodexEvent> = None;
    let mut tool_error: Option<CodexEvent> = None;
    let mut commentary: Option<CodexEvent> = None;
    let mut tool_activity: Option<CodexEvent> = None;
    let mut reasoning: Option<CodexEvent> = None;
    let mut user_prompt: Option<CodexEvent> = None;

    let mut waiting_call_id: Option<String> = None;

    for line in chunk.lines() {
        let ln = line.trim();
        if ln.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(ln) else {
            continue;
        };
        let typ = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ts = obj.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
        let ord = obj
            .get("ordinal")
            .map(|v| v.to_string())
            .unwrap_or_default();

        if matches!(typ, "token_usage_record" | "turn_context" | "world_state" | "session_meta") {
            continue;
        }

        if typ == "event_msg" {
            let Some(payload) = obj.get("payload") else { continue };
            let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if matches!(ptype, "token_count" | "thread_settings_applied") {
                continue;
            }
            if matches!(ptype, "task_complete" | "turn_complete" | "turn_completed") {
                let text = payload
                    .get("last_agent_message")
                    .or_else(|| payload.get("last_assistant_message"))
                    .or_else(|| payload.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                let keep_existing = text.is_empty()
                    && matches!(final_reply, Some(CodexEvent::FinalReply { ref text, .. }) if !text.is_empty());
                if !keep_existing {
                    let reply_key = build_codex_reply_key(&norm_path, turn_id, &text);
                    final_reply = Some(CodexEvent::FinalReply {
                        reply_key,
                        text,
                        sig: format!("codex|complete|{ord}|{turn_id}|{ts}"),
                    });
                }
                continue;
            }
            if matches!(ptype, "turn_aborted" | "task_aborted" | "error") {
                let reason = payload
                    .get("reason")
                    .or_else(|| payload.get("message"))
                    .or_else(|| payload.get("error"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(ptype);
                let lower = reason.to_ascii_lowercase();
                let is_error = ptype == "error"
                    || !(lower.contains("interrupt") || lower.contains("cancel") || lower.contains("abort"));
                aborted = Some(CodexEvent::Aborted {
                    is_error,
                    detail: reason.chars().take(80).collect(),
                    sig: format!("codex|abort|{ord}|{ts}"),
                });
                continue;
            }
            if ptype == "task_started" || ptype == "user_message" {
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                // New turn boundary inside the same poll chunk: clear stale prior-turn slots
                final_reply = None;
                aborted = None;
                waiting = None;
                waiting_call_id = None;
                tool_error = None;
                commentary = None;
                tool_activity = None;
                reasoning = None;
                user_prompt = Some(CodexEvent::UserPrompt {
                    sig: format!("codex|start|{ord}|{turn_id}|{ts}"),
                });
                continue;
            }
            if ptype == "item_completed" {
                let Some(item) = payload.get("item") else { continue };
                let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let turn_id = payload.get("turn_id").and_then(|v| v.as_str()).unwrap_or("");
                let item_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                match itype {
                    "UserMessage" => {
                        final_reply = None;
                        aborted = None;
                        waiting = None;
                        waiting_call_id = None;
                        tool_error = None;
                        commentary = None;
                        tool_activity = None;
                        reasoning = None;
                        user_prompt = Some(CodexEvent::UserPrompt {
                            sig: format!("codex|user|{ord}|{item_id}|{ts}"),
                        });
                    }
                    "Reasoning" => {
                        reasoning = Some(CodexEvent::Thinking {
                            detail: "codex reasoning".to_string(),
                            sig: format!("codex|reason|{ord}|{item_id}|{ts}"),
                        });
                    }
                    "AgentMessage" => {
                        let phase = item.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                        let text = extract_codex_content_text(item.get("content"));
                        if text.is_empty() {
                            continue;
                        }
                        let reply_key = build_codex_reply_key(&norm_path, turn_id, &text);
                        if phase == "commentary" {
                            commentary = Some(CodexEvent::Commentary {
                                reply_key,
                                text,
                                sig: format!("codex|commentary|{ord}|{item_id}|{ts}"),
                            });
                        } else {
                            final_reply = Some(CodexEvent::FinalReply {
                                reply_key,
                                text,
                                sig: format!("codex|final|{ord}|{item_id}|{ts}"),
                            });
                        }
                    }
                    "CommandExecution" | "Extension" | "FileChange" | "McpToolCall" => {
                        let tool_name = match itype {
                            "CommandExecution" => {
                                let cmd_str = item
                                    .get("command")
                                    .map(|v| v.to_string())
                                    .unwrap_or_default();
                                if cmd_str.contains("Get-Content") || cmd_str.contains("Get-ChildItem") {
                                    "read_file".to_string()
                                } else if cmd_str.contains("Select-String") || cmd_str.contains("rg ") {
                                    "grep_search".to_string()
                                } else {
                                    "exec_command".to_string()
                                }
                            }
                            "FileChange" => "apply_patch".to_string(),
                            "Extension" => item
                                .get("kind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("extension")
                                .to_string(),
                            _ => item
                                .get("tool")
                                .or_else(|| item.get("name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string(),
                        };
                        let failed = item
                            .get("status")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case("failed") || s.eq_ignore_ascii_case("error"))
                            .unwrap_or(false)
                            || item
                                .get("exit_code")
                                .and_then(|v| v.as_i64())
                                .map(|c| c != 0)
                                .unwrap_or(false);
                        if failed {
                            tool_error = Some(CodexEvent::ToolError {
                                detail: format!("{tool_name} error"),
                                tool_name,
                                sig: format!("codex|err|{ord}|{item_id}|{ts}"),
                            });
                        } else {
                            tool_activity = Some(CodexEvent::ToolRunning {
                                tool_name,
                                sig: format!("codex|tool|{ord}|{item_id}|{ts}"),
                            });
                        }
                    }
                    _ => {}
                }
            }
            continue;
        }

        if typ == "response_item" {
            let Some(payload) = obj.get("payload") else { continue };
            let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match ptype {
                "custom_tool_call_output" | "function_call_output" => {
                    if let Some(cid) = payload.get("call_id").and_then(|v| v.as_str()) {
                        if waiting_call_id.as_deref() == Some(cid) {
                            waiting = None;
                            waiting_call_id = None;
                        }
                    }
                }
                "custom_tool_call" | "function_call" => {
                    let raw_name = payload
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool");
                    let tool_name = infer_codex_exec_tool(
                        raw_name,
                        payload.get("input").or_else(|| payload.get("arguments")),
                    );
                    let cid = payload.get("call_id").and_then(|v| v.as_str()).unwrap_or("");
                    if matches!(
                        tool_name.as_str(),
                        "request_user_input_async" | "message_user" | "request_permissions"
                    ) {
                        let question = extract_codex_question(
                            payload.get("arguments").or_else(|| payload.get("input")),
                        );
                        waiting_call_id = if cid.is_empty() { None } else { Some(cid.to_string()) };
                        waiting = Some(CodexEvent::WaitingInput {
                            tool_name,
                            question,
                            sig: format!("codex|wait|{ord}|{cid}|{ts}"),
                        });
                    } else {
                        tool_activity = Some(CodexEvent::ToolRunning {
                            tool_name,
                            sig: format!("codex|run|{ord}|{cid}|{ts}"),
                        });
                    }
                }
                "reasoning" => {
                    let rid = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    reasoning = Some(CodexEvent::Thinking {
                        detail: "codex reasoning".to_string(),
                        sig: format!("codex|reasoning|{ord}|{rid}|{ts}"),
                    });
                }
                "message" => {
                    let role = payload.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let phase = payload.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                    let msg_id = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let text = extract_codex_content_text(payload.get("content"));
                    if text.is_empty() {
                        continue;
                    }
                    if role == "assistant" {
                        let turn_id = payload
                            .get("internal_chat_message_metadata_passthrough")
                            .and_then(|m| m.get("turn_id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let reply_key = build_codex_reply_key(&norm_path, turn_id, &text);
                        if phase == "commentary" {
                            commentary = Some(CodexEvent::Commentary {
                                reply_key,
                                text,
                                sig: format!("codex|msg_commentary|{ord}|{msg_id}|{ts}"),
                            });
                        } else if phase == "final_answer" || phase == "final" {
                            final_reply = Some(CodexEvent::FinalReply {
                                reply_key,
                                text,
                                sig: format!("codex|msg_final|{ord}|{msg_id}|{ts}"),
                            });
                        }
                    } else if role == "user" && !text.trim_start().starts_with("<environment_context>") {
                        final_reply = None;
                        aborted = None;
                        waiting = None;
                        waiting_call_id = None;
                        tool_error = None;
                        commentary = None;
                        tool_activity = None;
                        reasoning = None;
                        user_prompt = Some(CodexEvent::UserPrompt {
                            sig: format!("codex|msg_user|{ord}|{msg_id}|{ts}"),
                        });
                    }
                }
                _ => {}
            }
        }
    }

    // Prioritize meaningful state milestones within a single poll delta so fast tools (<350ms)
    // and mid-turn commentary are never masked by follow-up bookkeeping lines.
    final_reply
        .or(aborted)
        .or(waiting)
        .or(tool_error)
        .or(commentary)
        .or(tool_activity)
        .or(reasoning)
        .or(user_prompt)
}

struct CodexPollResult {
    mtimes: HashMap<PathBuf, f64>,
    offsets: HashMap<PathBuf, u64>,
    seen_keys: HashMap<PathBuf, String>,
    hot_paths: Vec<PathBuf>,
    initial_seeded: bool,
    did_full_scan: bool,
    events: Vec<(PathBuf, CodexEvent)>,
}

fn poll_codex_rollouts_tiered(
    root: &Path,
    mut mtimes: HashMap<PathBuf, f64>,
    mut offsets: HashMap<PathBuf, u64>,
    mut seen_keys: HashMap<PathBuf, String>,
    mut hot_paths: Vec<PathBuf>,
    hint: Option<PathBuf>,
    initial_seeded: bool,
    do_full_scan: bool,
) -> CodexPollResult {
    const HOT_WINDOW_SEC: f64 = 600.0;
    const ALWAYS_HOT_TOP_N: usize = 6;
    const FULL_SCAN_LIVE_CHECK_TOP_N: usize = 30;

    if !root.is_dir() {
        return CodexPollResult {
            mtimes,
            offsets,
            seen_keys,
            hot_paths,
            initial_seeded,
            did_full_scan: do_full_scan || !initial_seeded,
            events: Vec::new(),
        };
    }

    let now = now_secs();
    let active_hint = hint.filter(|h| h.is_file());
    if let Some(ref h) = active_hint {
        if !hot_paths.iter().any(|p| p == h) {
            hot_paths.push(h.clone());
        }
    }

    // `find_codex_rollout_files` returns files sorted newest-first by timestamped filename,
    // independent of Windows NTFS `mtime` caching on long-lived open handles.
    let is_full = !initial_seeded || do_full_scan;
    let mut scan_list: Vec<PathBuf> = if is_full {
        find_codex_rollout_files(root)
    } else {
        hot_paths.clone()
    };
    if let Some(ref h) = active_hint {
        if !scan_list.iter().any(|p| p == h) {
            scan_list.push(h.clone());
        }
    }
    let live_set: Option<HashSet<PathBuf>> = if is_full {
        Some(scan_list.iter().cloned().collect())
    } else {
        None
    };

    let mut events = Vec::new();
    let mut refreshed_hot: Vec<PathBuf> = Vec::new();
    if let Some(ref h) = active_hint {
        refreshed_hot.push(h.clone());
    }

    for (idx, path) in scan_list.into_iter().enumerate() {
        let Ok(meta) = fs::metadata(&path) else { continue };
        let Ok(mt_sys) = meta.modified() else { continue };
        let Ok(mt_dur) = mt_sys.duration_since(UNIX_EPOCH) else { continue };
        let mt = mt_dur.as_secs_f64();

        let prev_mt = mtimes.get(&path).copied();
        let prev_off = offsets.get(&path).copied();
        let is_top_hot = (do_full_scan || !initial_seeded) && idx < ALWAYS_HOT_TOP_N;
        let is_top_live = (do_full_scan || !initial_seeded) && idx < FULL_SCAN_LIVE_CHECK_TOP_N;
        let is_already_hot = hot_paths.iter().any(|p| p == &path) || active_hint.as_ref() == Some(&path);
        let is_recent_activity = (now - mt) <= HOT_WINDOW_SEC
            || prev_mt.map(|pm| (now - pm) <= HOT_WINDOW_SEC).unwrap_or(false);

        if (do_full_scan || !initial_seeded)
            && (is_top_hot || is_recent_activity)
            && !refreshed_hot.iter().any(|p| p == &path)
        {
            refreshed_hot.push(path.clone());
        }

        if prev_off.is_none() && !initial_seeded {
            // Seed top recent threads with true open-handle live byte length (immune to NTFS caching)
            let init_len = if is_top_live || is_recent_activity {
                live_file_len(&path).unwrap_or_else(|| meta.len())
            } else {
                meta.len()
            };
            mtimes.insert(path.clone(), if is_top_hot { now } else { mt });
            offsets.insert(path, init_len);
            continue;
        }

        // Single open-handle check + incremental read (immune to cached NTFS `mtime`)
        let need_live_check = prev_off.is_none()
            || is_already_hot
            || is_top_live
            || is_recent_activity
            || prev_mt.map(|pm| mt > pm + 0.005).unwrap_or(true)
            || prev_off.map(|po| meta.len() != po).unwrap_or(true);
        if !need_live_check {
            continue;
        }
        let (chunk, next_off) = match read_appended_if_grown(&path, prev_off, 262_144) {
            Some(AppendRead::Appended(c, o)) => (c, o),
            _ => continue,
        };
        offsets.insert(path.clone(), next_off);
        mtimes.insert(path.clone(), now.max(mt));
        if !hot_paths.iter().any(|p| p == &path) {
            hot_paths.push(path.clone());
        }
        if (do_full_scan || !initial_seeded) && !refreshed_hot.iter().any(|p| p == &path) {
            refreshed_hot.push(path.clone());
        }

        if chunk.trim().is_empty() {
            continue;
        }
        let Some(ev) = parse_codex_delta_event(&path, &chunk) else {
            continue;
        };
        let sig = ev.sig().to_string();
        if seen_keys.get(&path).map(|s| s.as_str()) == Some(sig.as_str()) {
            continue;
        }
        seen_keys.insert(path.clone(), sig);
        events.push((path, ev));
    }

    if let Some(ref live) = live_set {
        mtimes.retain(|p, _| live.contains(p));
        offsets.retain(|p, _| live.contains(p));
        seen_keys.retain(|p, _| live.contains(p));
    }

    if do_full_scan || !initial_seeded {
        hot_paths = refreshed_hot;
    } else {
        hot_paths.retain(|p| {
            active_hint.as_ref() == Some(p)
                || mtimes
                    .get(p)
                    .map(|&mt| (now - mt) <= HOT_WINDOW_SEC)
                    .unwrap_or(true)
        });
    }

    CodexPollResult {
        mtimes,
        offsets,
        seen_keys,
        hot_paths,
        initial_seeded: true,
        did_full_scan: do_full_scan || !initial_seeded,
        events,
    }
}

fn dispatch_codex_watcher_event(hub: &Arc<StateHub>, path: &Path, ev: CodexEvent) {
    let path_str = path.to_string_lossy().to_string();
    match ev {
        CodexEvent::UserPrompt { .. } => {
            hub.mark_codex_turn_activity(true);
            if !hub.is_preserving_recent_tool_error_for(AgentKind::Codex) {
                let (cur_state, cur_source, _, _) = hub.state_and_source();
                if cur_state != "thinking" || AgentKind::from_source(&cur_source) != AgentKind::Codex {
                    let _ = hub.set_state(
                        "thinking",
                        "codex:watcher",
                        "codex prompt",
                        None,
                        Some(300.0),
                        "idle",
                        "",
                        Vec::new(),
                    );
                }
            }
        }
        CodexEvent::Thinking { detail, .. } => {
            hub.mark_codex_turn_activity(true);
            if !hub.is_preserving_recent_tool_error_for(AgentKind::Codex) {
                let (cur_state, cur_source, _, _) = hub.state_and_source();
                if cur_state != "thinking" || AgentKind::from_source(&cur_source) != AgentKind::Codex {
                    let _ = hub.set_state(
                        "thinking",
                        "codex:watcher",
                        &detail,
                        None,
                        Some(300.0),
                        "idle",
                        "",
                        Vec::new(),
                    );
                }
            }
        }
        CodexEvent::Commentary { reply_key, text, .. } => {
            hub.mark_codex_turn_activity(true);
            if hub.is_preserving_recent_tool_error_for(AgentKind::Codex) {
                return;
            }
            let sentences = extract_reply_sentences(&text, 3, 96);
            hub.record_announced_reply_key(reply_key);
            let fresh_mid = hub.filter_new_bubbles(sentences);
            if !fresh_mid.is_empty() {
                let mid_dur = (1.1 + 0.3 * fresh_mid.len() as f64).max(1.4);
                let _ = hub.set_sequence(
                    vec![
                        SeqStep {
                            state: "responding".to_string(),
                            duration: mid_dur,
                            min_duration: 1.4,
                            detail: "commentary".to_string(),
                            camera: None,
                            bubble: String::new(),
                            bubbles: fresh_mid,
                            extract_bubble: false,
                        },
                        SeqStep {
                            state: "working".to_string(),
                            duration: 300.0,
                            min_duration: 0.0,
                            detail: "codex working".to_string(),
                            camera: None,
                            bubble: "작업 진행 중...".to_string(),
                            bubbles: Vec::new(),
                            extract_bubble: false,
                        },
                        SeqStep {
                            state: "idle".to_string(),
                            duration: 0.0,
                            min_duration: 0.0,
                            detail: String::new(),
                            camera: None,
                            bubble: String::new(),
                            bubbles: Vec::new(),
                            extract_bubble: false,
                        },
                    ],
                    "codex:watcher",
                    "commentary",
                    Some(path_str),
                );
            }
        }
        CodexEvent::ToolRunning { tool_name, .. } => {
            hub.mark_codex_turn_activity(true);
            if hub.is_preserving_recent_tool_error_for(AgentKind::Codex) {
                return;
            }
            // Let a just-emitted Codex commentary bubble play briefly (~1.3s) before switching to working
            {
                let (cur_state, cur_source, cur_detail, cur_updated) = hub.state_and_source();
                if cur_state == "responding"
                    && cur_source == "codex:watcher"
                    && cur_detail == "commentary"
                    && (now_secs() - cur_updated) < 1.3
                {
                    return;
                }
            }
            let tool_bub = tool_bubble(&tool_name);
            let _ = hub.set_state(
                "working",
                "codex:watcher",
                &tool_name,
                None,
                Some(300.0),
                "idle",
                &tool_bub,
                Vec::new(),
            );
        }
        CodexEvent::WaitingInput { tool_name, question, .. } => {
            hub.mark_codex_turn_activity(true);
            let q_bubble = question.unwrap_or_else(|| "어떻게 진행할까요? 확인을 기다리고 있어요!".to_string());
            let _ = hub.set_state(
                "waiting",
                "codex:watcher",
                &tool_name,
                None,
                Some(300.0),
                "idle",
                &q_bubble,
                Vec::new(),
            );
        }
        CodexEvent::ToolError { tool_name, detail, .. } => {
            hub.mark_codex_turn_activity(true);
            let _ = hub.set_state(
                "error",
                "codex:watcher",
                &detail,
                None,
                Some(2.5),
                "thinking",
                &format!("{tool_name} 오류 발생"),
                Vec::new(),
            );
        }
        CodexEvent::AnalyzingResults { tool_name, .. } => {
            hub.mark_codex_turn_activity(true);
            if !hub.is_preserving_recent_tool_error_for(AgentKind::Codex) {
                let (cur_state, _, _, _) = hub.state_and_source();
                if cur_state != "thinking" && cur_state != "responding" && cur_state != "done" {
                    let _ = hub.set_state(
                        "thinking",
                        "codex:watcher",
                        &format!("{tool_name} done"),
                        None,
                        Some(300.0),
                        "idle",
                        "",
                        Vec::new(),
                    );
                }
            }
        }
        CodexEvent::FinalReply { reply_key, text, .. } => {
            let sentences = extract_reply_sentences(&text, 3, 96);
            hub.on_watcher_final_reply_from("codex:watcher", reply_key, sentences, Some(path_str));
        }
        CodexEvent::Aborted { is_error, detail, .. } => {
            hub.mark_codex_turn_activity(false);
            if is_error {
                let _ = hub.set_state(
                    "error",
                    "codex:watcher",
                    &detail,
                    None,
                    Some(6.0),
                    "idle",
                    "작업 중 오류가 발생했습니다.",
                    Vec::new(),
                );
            } else {
                let _ = hub.set_state(
                    "idle",
                    "codex:watcher",
                    &detail,
                    None,
                    None,
                    "idle",
                    "",
                    Vec::new(),
                );
            }
        }
    }
}

/// Passive background transcript watcher for both Antigravity (`transcript.jsonl`) and
/// Codex Desktop App / CLI (`~/.codex/sessions/**/rollout-*.jsonl`).
/// Uses tiered hot/cold open-handle byte-offset scanning: active/recent conversations &
/// hook-hinted paths are checked on a fast cadence (350ms active / 1000ms idle), while full
/// directory discovery runs every 2.5s active/idle (10s resting) off the Tokio async worker
/// pool via `spawn_blocking`.
pub fn spawn_transcript_watcher(hub: Arc<StateHub>) {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        hub.attach_runtime(h);
    }
    tokio::spawn(async move {
        const ACTIVE_FULL_SCAN_INTERVAL: Duration = Duration::from_millis(2500);
        const RESTING_FULL_SCAN_INTERVAL: Duration = Duration::from_secs(10);

        let mut mtimes: HashMap<PathBuf, f64> = HashMap::new();
        let mut offsets: HashMap<PathBuf, u64> = HashMap::new();
        let mut pending_tools: HashMap<PathBuf, usize> = HashMap::new();
        let mut seen_keys: HashMap<PathBuf, String> = HashMap::new();
        let mut hot_paths: Vec<PathBuf> = Vec::new();
        let mut initial_seeded = false;
        let mut last_full_scan = Instant::now()
            .checked_sub(ACTIVE_FULL_SCAN_INTERVAL)
            .unwrap_or_else(Instant::now);

        let mut codex_mtimes: HashMap<PathBuf, f64> = HashMap::new();
        let mut codex_offsets: HashMap<PathBuf, u64> = HashMap::new();
        let mut codex_seen_keys: HashMap<PathBuf, String> = HashMap::new();
        let mut codex_hot_paths: Vec<PathBuf> = Vec::new();
        let mut codex_initial_seeded = false;
        let mut codex_last_full_scan = Instant::now()
            .checked_sub(ACTIVE_FULL_SCAN_INTERVAL)
            .unwrap_or_else(Instant::now);

        // Seed initial latest reply key asynchronously off the UI thread so startup never blocks on disk I/O
        let init_key = tokio::task::spawn_blocking(|| {
            extract_latest_reply_info(None, 3, 96, 240.0, false).map(|(k, _)| k)
        })
        .await
        .ok()
        .flatten();
        hub.seed_initial_reply_key_if_unset(init_key);

        loop {
            let st_code = hub.current_state_code();
            let is_resting = st_code == STATE_DROWSY || st_code == STATE_SLEEPING;

            if let Some(root) = brain_root_dir() {
                let hint = hub.active_transcript_hint();
                let full_interval = if is_resting {
                    RESTING_FULL_SCAN_INTERVAL
                } else {
                    ACTIVE_FULL_SCAN_INTERVAL
                };
                let do_full_scan = !initial_seeded || last_full_scan.elapsed() >= full_interval;

                // Skip spawning a blocking task when there are no hot files/hints and full scan is not due
                if do_full_scan || !hot_paths.is_empty() || hint.is_some() {
                    let cur_mtimes = std::mem::take(&mut mtimes);
                    let cur_offsets = std::mem::take(&mut offsets);
                    let cur_pending = std::mem::take(&mut pending_tools);
                    let cur_seen = std::mem::take(&mut seen_keys);
                    let cur_hot = std::mem::take(&mut hot_paths);

                    let res = tokio::task::spawn_blocking(move || {
                        poll_transcripts_tiered(
                            &root,
                            cur_mtimes,
                            cur_offsets,
                            cur_pending,
                            cur_seen,
                            cur_hot,
                            hint,
                            initial_seeded,
                            do_full_scan,
                        )
                    })
                    .await;

                    if let Ok(poll) = res {
                        mtimes = poll.mtimes;
                        offsets = poll.offsets;
                        pending_tools = poll.pending_tools;
                        seen_keys = poll.seen_keys;
                        hot_paths = poll.hot_paths;
                        initial_seeded = poll.initial_seeded;
                        if poll.did_full_scan {
                            last_full_scan = Instant::now();
                        }

                        for (path, ev) in poll.events {
                            let path_str = path.to_string_lossy().to_string();
                            match ev {
                                TranscriptEvent::UserPrompt { .. } => {
                                    hub.sync_turn_cursor(Some(&path_str));
                                    hub.mark_turn_activity(true, false);
                                    if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                        let (cur_state, _, _, _) = hub.state_and_source();
                                        if cur_state != "thinking" {
                                            let _ = hub.set_state(
                                                "thinking",
                                                "watcher",
                                                "user prompt",
                                                None,
                                                Some(300.0),
                                                "idle",
                                                "",
                                                Vec::new(),
                                            );
                                        }
                                    }
                                }
                                TranscriptEvent::SystemWake { .. } => {
                                    hub.mark_turn_activity(false, true);
                                    if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                        let (cur_state, _, _, _) = hub.state_and_source();
                                        if cur_state != "thinking" && cur_state != "responding" && cur_state != "done" {
                                            let _ = hub.set_state(
                                                "thinking",
                                                "watcher",
                                                "processing update",
                                                None,
                                                Some(300.0),
                                                "idle",
                                                "",
                                                Vec::new(),
                                            );
                                        }
                                    }
                                }
                                TranscriptEvent::ToolError { detail, .. } => {
                                    hub.mark_turn_activity(false, true);
                                    if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                        let _ = hub.set_state(
                                            "error",
                                            "watcher",
                                            &detail,
                                            None,
                                            Some(2.5),
                                            "thinking",
                                            "도구 실행 오류 발생",
                                            Vec::new(),
                                        );
                                    }
                                }
                                TranscriptEvent::ToolRunningKeepalive { .. } => {
                                    hub.mark_turn_activity(false, false);
                                    if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                        let (cur_state, _, _, _) = hub.state_and_source();
                                        if matches!(cur_state.as_str(), "idle" | "thinking") {
                                            let _ = hub.set_state(
                                                "working",
                                                "watcher",
                                                "tool",
                                                None,
                                                Some(300.0),
                                                "idle",
                                                "작업 진행 중...",
                                                Vec::new(),
                                            );
                                        }
                                    }
                                }
                                TranscriptEvent::AllToolsDone { mid_reply_key, .. } => {
                                    hub.mark_turn_activity(false, true);
                                    if let Some(k) = mid_reply_key {
                                        hub.record_announced_reply_key(k);
                                    }
                                    if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                        let (cur_state, _, _, _) = hub.state_and_source();
                                        if cur_state != "thinking" && cur_state != "responding" && cur_state != "done" {
                                            let _ = hub.set_state(
                                                "thinking",
                                                "watcher",
                                                "analyzing results",
                                                None,
                                                Some(300.0),
                                                "idle",
                                                "",
                                                Vec::new(),
                                            );
                                        }
                                    }
                                }
                                TranscriptEvent::PlannerStep {
                                    obj: latest,
                                    all_tools_done,
                                    ..
                                } => {
                                    let tool_calls = latest.get("tool_calls").and_then(|v| v.as_array());
                                    let has_tools = tool_calls.map(|a| !a.is_empty()).unwrap_or(false);
                                    let raw_content = latest
                                        .get("content")
                                        .or_else(|| latest.get("response"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let sentences = if !raw_content.trim().is_empty()
                                        && !raw_content.trim_start().starts_with("Created At:")
                                    {
                                        extract_reply_sentences(raw_content, 3, 96)
                                    } else {
                                        Vec::new()
                                    };

                                    if has_tools {
                                        if all_tools_done {
                                            // All tool calls in this step have already finished (`status: "DONE"`):
                                            // the model is now thinking for the next invocation, so NEVER overwrite
                                            // `thinking` with `working`.
                                            hub.mark_turn_activity(false, true);
                                            if !sentences.is_empty() {
                                                hub.record_announced_reply_key(build_reply_key(&path, &latest, &sentences[0]));
                                            }
                                            if !hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                                let (cur_state, _, _, _) = hub.state_and_source();
                                                if cur_state != "thinking" && cur_state != "responding" && cur_state != "done" {
                                                    let _ = hub.set_state(
                                                        "thinking",
                                                        "watcher",
                                                        "analyzing results",
                                                        None,
                                                        Some(300.0),
                                                        "idle",
                                                        "",
                                                        Vec::new(),
                                                    );
                                                }
                                            }
                                            continue;
                                        }

                                        hub.mark_turn_activity(false, true);
                                        let tool_name = pick_tool_name(tool_calls.unwrap());
                                        if tool_name == "ask_question" || tool_name == "request_review" {
                                            let mut q_bubble = "어떻게 진행할까요? 선택을 기다리고 있어요!".to_string();
                                            if let Some(tcs) = tool_calls {
                                                for tc in tcs {
                                                    if tc.get("name").and_then(|v| v.as_str()) == Some("ask_question") {
                                                        let args_val = tc.get("arguments").or_else(|| tc.get("args"));
                                                        let parsed_args = match args_val {
                                                            Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok(),
                                                            Some(v) => Some(v.clone()),
                                                            None => None,
                                                        };
                                                        if let Some(q) = parsed_args
                                                            .as_ref()
                                                            .and_then(|a| a.get("questions"))
                                                            .and_then(|qs| qs.as_array())
                                                            .and_then(|arr| arr.first())
                                                            .and_then(|item| item.get("question"))
                                                            .and_then(|v| v.as_str())
                                                        {
                                                            if let Some(first) = extract_reply_sentences(q, 1, 90).into_iter().next() {
                                                                q_bubble = first;
                                                            }
                                                        }
                                                        break;
                                                    }
                                                }
                                            }
                                            let _ = hub.set_state(
                                                "waiting",
                                                "watcher",
                                                &tool_name,
                                                None,
                                                Some(300.0),
                                                "idle",
                                                &q_bubble,
                                                Vec::new(),
                                            );
                                            continue;
                                        }
                                        if hub.is_preserving_recent_tool_error_for(AgentKind::Antigravity) {
                                            continue;
                                        }
                                        let tool_bub = tool_bubble(&tool_name);
                                        let fresh_mid = if !sentences.is_empty() {
                                            hub.record_announced_reply_key(build_reply_key(&path, &latest, &sentences[0]));
                                            hub.filter_new_bubbles(sentences)
                                        } else {
                                            Vec::new()
                                        };
                                        if !fresh_mid.is_empty() {
                                            let mid_dur = (1.1 + 0.3 * fresh_mid.len() as f64).max(1.4);
                                            let _ = hub.set_sequence(
                                                vec![
                                                    SeqStep {
                                                        state: "responding".to_string(),
                                                        duration: mid_dur,
                                                        min_duration: 1.4,
                                                        detail: "summary".to_string(),
                                                        camera: None,
                                                        bubble: String::new(),
                                                        bubbles: fresh_mid,
                                                        extract_bubble: false,
                                                    },
                                                    SeqStep {
                                                        state: "working".to_string(),
                                                        duration: 300.0,
                                                        min_duration: 0.0,
                                                        detail: tool_name.clone(),
                                                        camera: None,
                                                        bubble: tool_bub,
                                                        bubbles: Vec::new(),
                                                        extract_bubble: false,
                                                    },
                                                    SeqStep {
                                                        state: "idle".to_string(),
                                                        duration: 0.0,
                                                        min_duration: 0.0,
                                                        detail: String::new(),
                                                        camera: None,
                                                        bubble: String::new(),
                                                        bubbles: Vec::new(),
                                                        extract_bubble: false,
                                                    },
                                                ],
                                                "watcher",
                                                &tool_name,
                                                Some(path_str),
                                            );
                                        } else {
                                            let _ = hub.set_state(
                                                "working",
                                                "watcher",
                                                &tool_name,
                                                None,
                                                Some(300.0),
                                                "idle",
                                                &tool_bub,
                                                Vec::new(),
                                            );
                                        }
                                    } else if !sentences.is_empty() {
                                        let reply_key = build_reply_key(&path, &latest, &sentences[0]);
                                        hub.on_watcher_final_reply(reply_key, sentences, Some(path_str));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if let Some(codex_root) = codex_sessions_root_dir() {
                let codex_hint = hub.active_codex_transcript_hint();
                // Discover new Codex threads quickly (2.5s active/idle, 10s resting)
                // because Windows NTFS freezes `mtime` on long-lived rollout handles.
                let full_interval = if is_resting {
                    RESTING_FULL_SCAN_INTERVAL
                } else {
                    Duration::from_millis(2500)
                };
                let do_full_scan =
                    !codex_initial_seeded || codex_last_full_scan.elapsed() >= full_interval;

                if do_full_scan || !codex_hot_paths.is_empty() || codex_hint.is_some() {
                    let cur_mtimes = std::mem::take(&mut codex_mtimes);
                    let cur_offsets = std::mem::take(&mut codex_offsets);
                    let cur_seen = std::mem::take(&mut codex_seen_keys);
                    let cur_hot = std::mem::take(&mut codex_hot_paths);

                    let res = tokio::task::spawn_blocking(move || {
                        poll_codex_rollouts_tiered(
                            &codex_root,
                            cur_mtimes,
                            cur_offsets,
                            cur_seen,
                            cur_hot,
                            codex_hint,
                            codex_initial_seeded,
                            do_full_scan,
                        )
                    })
                    .await;

                    if let Ok(poll) = res {
                        codex_mtimes = poll.mtimes;
                        codex_offsets = poll.offsets;
                        codex_seen_keys = poll.seen_keys;
                        codex_hot_paths = poll.hot_paths;
                        codex_initial_seeded = poll.initial_seeded;
                        if poll.did_full_scan {
                            codex_last_full_scan = Instant::now();
                        }
                        for (path, ev) in poll.events {
                            dispatch_codex_watcher_event(&hub, &path, ev);
                        }
                    }
                }
            }

            let poll_ms = if hub.uia_watch_status().active || hub.is_codex_turn_active() {
                350
            } else if is_resting {
                2000
            } else {
                1000
            };
            tokio::time::sleep(Duration::from_millis(poll_ms)).await;
        }
    });
}

fn is_valid_port_suffix(port: &str) -> bool {
    !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
}

fn allowed_cors_origin(origin: Option<&str>) -> Option<&str> {
    let o = origin?.trim();
    if o == "http://tauri.localhost"
        || o == "https://tauri.localhost"
        || o == "tauri://localhost"
        || o == "http://127.0.0.1"
        || o == "http://localhost"
    {
        return Some(o);
    }
    if let Some(port) = o.strip_prefix("http://127.0.0.1:").or_else(|| o.strip_prefix("http://localhost:")) {
        if is_valid_port_suffix(port) {
            return Some(o);
        }
    }
    None
}

fn cors_header_block(origin: Option<&str>) -> String {
    if let Some(o) = allowed_cors_origin(origin) {
        format!(
            "Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n"
        )
    } else {
        String::new()
    }
}

async fn write_json_response(
    stream: &mut TcpStream,
    status: &str,
    body: &Value,
    origin: Option<&str>,
) {
    let payload = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let cors = cors_header_block(origin);
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{cors}Connection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(&payload).await;
    let _ = stream.flush().await;
}

async fn handle_http_connection(mut stream: TcpStream, hub: Arc<StateHub>) {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let hdr_end;

    // Read headers
    loop {
        let n = match tokio::time::timeout(Duration::from_secs(3), stream.read(&mut tmp)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => return,
            Ok(Ok(n)) => n,
        };
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            hdr_end = pos + 4;
            break;
        }
        if buf.len() > 65_536 {
            return;
        }
    }

    let header_str = String::from_utf8_lossy(&buf[..hdr_end]).to_string();
    let mut lines = header_str.lines();
    let Some(request_line) = lines.next() else {
        return;
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    let mut content_len: usize = 0;
    let mut bad_content_len = false;
    let mut req_origin: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                match v.trim().parse::<usize>() {
                    Ok(n) => content_len = n,
                    Err(_) => bad_content_len = true,
                }
            } else if k.eq_ignore_ascii_case("origin") {
                req_origin = Some(v.trim().to_string());
            }
        }
    }
    let origin_ref = req_origin.as_deref();

    if bad_content_len {
        write_json_response(
            &mut stream,
            "400 Bad Request",
            &json!({"ok": false, "error": "Invalid Content-Length"}),
            origin_ref,
        )
        .await;
        return;
    }

    // Block cross-origin requests from external websites
    if origin_ref.is_some() && allowed_cors_origin(origin_ref).is_none() {
        write_json_response(
            &mut stream,
            "403 Forbidden",
            &json!({"ok": false, "error": "Origin not allowed"}),
            None,
        )
        .await;
        return;
    }

    if method == "OPTIONS" {
        let cors = cors_header_block(origin_ref);
        let resp = format!("HTTP/1.1 204 No Content\r\n{cors}Connection: close\r\n\r\n");
        let _ = stream.write_all(resp.as_bytes()).await;
        return;
    }

    if method == "GET" && path == "/api/health" {
        let snap = hub.snapshot();
        write_json_response(
            &mut stream,
            "200 OK",
            &json!({
                "ok": true,
                "state": snap.state,
                "workSec": snap.work_sec,
                "clients": hub.client_count(),
                "uptime": hub.uptime(),
                "native": true
            }),
            origin_ref,
        )
        .await;
        return;
    }

    if method == "GET" && path == "/api/state" {
        let snap = hub.snapshot();
        let val = serde_json::to_value(&snap).unwrap_or_else(|_| json!({}));
        write_json_response(&mut stream, "200 OK", &val, origin_ref).await;
        return;
    }

    if method == "GET" && path == "/api/events" {
        let cors = cors_header_block(origin_ref);
        let hdr = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n{cors}\r\n"
        );
        if stream.write_all(hdr.as_bytes()).await.is_err() {
            return;
        }
        let mut rx = hub.subscribe();
        // Send initial state immediately
        let init = hub.snapshot();
        if let Ok(s) = serde_json::to_string(&init) {
            let chunk = format!("event: state\ndata: {s}\n\n");
            if stream.write_all(chunk.as_bytes()).await.is_err() {
                return;
            }
            let _ = stream.flush().await;
        }

        let mut eof_buf = [0u8; 64];
        loop {
            tokio::select! {
                recv_res = tokio::time::timeout(Duration::from_secs(15), rx.recv()) => {
                    match recv_res {
                        Ok(Ok(snap)) => {
                            if let Ok(s) = serde_json::to_string(&snap) {
                                let chunk = format!("event: state\ndata: {s}\n\n");
                                if stream.write_all(chunk.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = stream.flush().await;
                            }
                        }
                        Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                            // Immediately resync lagged SSE clients with latest snapshot
                            let snap = hub.snapshot();
                            if let Ok(s) = serde_json::to_string(&snap) {
                                let chunk = format!("event: state\ndata: {s}\n\n");
                                if stream.write_all(chunk.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = stream.flush().await;
                            }
                        }
                        Ok(Err(broadcast::error::RecvError::Closed)) => break,
                        Err(_) => {
                            if stream.write_all(b": keepalive\n\n").await.is_err() {
                                break;
                            }
                            let _ = stream.flush().await;
                        }
                    }
                }
                read_res = stream.read(&mut eof_buf) => {
                    match read_res {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            }
        }
        return;
    }

    if method == "GET" && path == "/api/skins" {
        let (list, active) = tokio::task::spawn_blocking(|| {
            (
                skins::discover_skins("http://127.0.0.1:8765"),
                skins::read_active_skin(),
            )
        })
        .await
        .unwrap_or_default();
        write_json_response(
            &mut stream,
            "200 OK",
            &json!({ "ok": true, "skins": list, "active": active }),
            origin_ref,
        )
        .await;
        return;
    }

    if method == "GET" && path.starts_with("/api/skins/") {
        let rest = &path["/api/skins/".len()..];
        if let Some((skin_id, filename)) = rest.split_once('/') {
            let sid = skin_id.to_string();
            let fname = filename.to_string();
            let png_bytes = tokio::task::spawn_blocking(move || {
                skins::resolve_skin_png(&sid, &fname).and_then(|p| fs::read(&p).ok())
            })
            .await
            .ok()
            .flatten();
            if let Some(bytes) = png_bytes {
                let cors = cors_header_block(origin_ref);
                let content_type = if filename.split('?').next().unwrap_or(filename).ends_with(".webp") {
                    "image/webp"
                } else {
                    "image/png"
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{cors}Connection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
                let _ = stream.flush().await;
                return;
            }
        }
        write_json_response(
            &mut stream,
            "404 Not Found",
            &json!({"ok": false, "error": "Skin file not found"}),
            origin_ref,
        )
        .await;
        return;
    }

    if method == "POST" && path == "/api/skins/reload" {
        if content_len > 16_384 {
            write_json_response(
                &mut stream,
                "413 Payload Too Large",
                &json!({"ok": false, "error": "Payload too large"}),
                origin_ref,
            )
            .await;
            return;
        }
        let mut body = buf[hdr_end..].to_vec();
        while body.len() < content_len {
            let n = match tokio::time::timeout(Duration::from_secs(1), stream.read(&mut tmp)).await {
                Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
                Ok(Ok(n)) => n,
            };
            body.extend_from_slice(&tmp[..n]);
        }
        if body.len() < content_len {
            write_json_response(
                &mut stream,
                "400 Bad Request",
                &json!({"ok": false, "error": "Incomplete request body"}),
                origin_ref,
            )
            .await;
            return;
        }
        body.truncate(content_len);
        let activate = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.get("activate").and_then(|a| a.as_str()).map(|s| s.to_string()));
        let hub_bg = Arc::clone(&hub);
        let (list, active) = tokio::task::spawn_blocking(move || {
            if let Some(ref act) = activate {
                skins::write_active_skin(act);
            }
            hub_bg.trigger_skins_reload(activate);
            (
                skins::discover_skins("http://127.0.0.1:8765"),
                skins::read_active_skin(),
            )
        })
        .await
        .unwrap_or_default();
        write_json_response(
            &mut stream,
            "200 OK",
            &json!({ "ok": true, "skins": list, "active": active }),
            origin_ref,
        )
        .await;
        return;
    }

    if method == "POST" && path == "/api/state" {
        if content_len > 1_048_576 {
            write_json_response(
                &mut stream,
                "413 Payload Too Large",
                &json!({"ok": false, "error": "Payload too large"}),
                origin_ref,
            )
            .await;
            return;
        }
        let mut body = buf[hdr_end..].to_vec();
        let capped = content_len;
        while body.len() < capped {
            let n = match tokio::time::timeout(Duration::from_secs(2), stream.read(&mut tmp)).await {
                Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
                Ok(Ok(n)) => n,
            };
            body.extend_from_slice(&tmp[..n]);
        }
        if body.len() < capped {
            write_json_response(
                &mut stream,
                "400 Bad Request",
                &json!({"ok": false, "error": "Incomplete request body"}),
                origin_ref,
            )
            .await;
            return;
        }
        body.truncate(capped);

        let parsed: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                write_json_response(
                    &mut stream,
                    "400 Bad Request",
                    &json!({"ok": false, "error": "Invalid JSON"}),
                    origin_ref,
                )
                .await;
                return;
            }
        };

        let hub_bg = Arc::clone(&hub);
        let post_res = tokio::task::spawn_blocking(move || hub_bg.handle_post_json(&parsed))
            .await
            .unwrap_or_else(|e| Err(format!("Internal task error: {e}")));
        match post_res {
            Ok(snap) => {
                let mut obj = serde_json::to_value(&snap).unwrap_or_else(|_| json!({}));
                if let Some(map) = obj.as_object_mut() {
                    map.insert("ok".to_string(), json!(true));
                }
                write_json_response(&mut stream, "200 OK", &obj, origin_ref).await;
            }
            Err(err) => {
                write_json_response(
                    &mut stream,
                    "400 Bad Request",
                    &json!({"ok": false, "error": err}),
                    origin_ref,
                )
                .await;
            }
        }
        return;
    }

    write_json_response(
        &mut stream,
        "404 Not Found",
        &json!({"ok": false, "error": "Not Found"}),
        origin_ref,
    )
    .await;
}

/// Start the embedded local HTTP/SSE bridge on `127.0.0.1:8765`.
pub fn spawn_http_bridge(hub: Arc<StateHub>, port: u16) {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        hub.attach_runtime(h);
    }
    tokio::spawn(async move {
        let addr = format!("127.0.0.1:{port}");
        let Ok(listener) = TcpListener::bind(&addr).await else {
            eprintln!("[bridge] Port {port} already in use; relying on existing local bridge / Tauri events.");
            return;
        };
        let conn_limit = Arc::new(tokio::sync::Semaphore::new(32));
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                drop(stream);
                continue;
            };
            let h = Arc::clone(&hub);
            tokio::spawn(async move {
                let _permit = permit;
                handle_http_connection(stream, h).await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uia_stream_update_from_non_tokio_thread_does_not_panic() {
        let hub = StateHub::new();
        hub.mark_turn_activity(true, false);
        let h = Arc::clone(&hub);
        let handle = std::thread::spawn(move || {
            h.on_uia_stream_update(vec!["테스트 스트리밍 문장입니다.".to_string()], false);
            h.on_uia_stream_update(vec!["최종 응답 문장입니다.".to_string()], true);
            let _ = h.set_state("working", "test", "cmd", None, Some(0.05), "idle", "실행 중...", Vec::new());
        });
        handle.join().expect("non-tokio thread must never panic on StateHub calls");
        let snap = hub.snapshot();
        assert!(snap.seq >= 2);
    }

    #[test]
    fn extreme_ttl_and_duration_values_never_panic() {
        let hub = StateHub::new();
        for bad_ttl in [Some(f64::NAN), Some(f64::INFINITY), Some(f64::NEG_INFINITY), Some(1e308), Some(-5.0)] {
            let res = hub.set_state("working", "test", "ttl", None, bad_ttl, "idle", "", Vec::new());
            assert!(res.is_ok());
        }
        let seq_res = hub.handle_post_json(&json!({
            "source": "test",
            "sequence": [
                {"state": "responding", "duration": 1e308, "minDuration": -10.0},
                {"state": "idle"}
            ]
        }));
        assert!(seq_res.is_ok());
    }

    #[test]
    fn post_invocation_fallback_preserves_recent_tool_error() {
        let hub = StateHub::new();
        let _ = hub
            .handle_post_json(&json!({
                "state": "error",
                "source": "hook:PostToolUse",
                "detail": "run_command error",
                "ttl": 2.5,
                "nextState": "working"
            }))
            .expect("error state accepted");
        let snap = hub
            .handle_post_json(&json!({
                "state": "responding",
                "source": "hook:PostInvocation",
                "onlyIfNewReply": true,
                "fallbackState": "working"
            }))
            .expect("fallback handled");
        assert_eq!(snap.state, "error", "recent PostToolUse error must not be immediately clobbered");
    }

    #[test]
    fn cors_origin_validation_rejects_spoofed_hosts() {
        assert!(allowed_cors_origin(Some("http://127.0.0.1:8765")).is_some());
        assert!(allowed_cors_origin(Some("http://localhost:3000")).is_some());
        assert!(allowed_cors_origin(Some("http://tauri.localhost")).is_some());
        assert!(allowed_cors_origin(Some("http://localhost:80@evil.example")).is_none());
        assert!(allowed_cors_origin(Some("http://localhost.evil.example")).is_none());
        assert!(allowed_cors_origin(Some("https://evil.example")).is_none());
    }

    #[test]
    fn work_clock_cools_in_idle_and_resets_after_drowsy_rest() {
        let hub = StateHub::new();
        {
            let mut g = hub.lock_inner();
            g.current.state = "idle".to_string();
            g.work_sec = 1200.0;
            g.idle_sec = 0.0;
            let base = g.work_last_ts;
            StateHub::advance_work_clock(&mut g, base + 60.0, None);
            assert!((g.work_sec - 1080.0).abs() < 0.01);
            StateHub::advance_work_clock(&mut g, base + 305.0, Some("thinking"));
            assert_eq!(g.work_sec, 0.0);
        }
    }

    #[test]
    fn tiered_transcript_watcher_promotes_hot_and_hint_paths() {
        let tmp = std::env::temp_dir().join(format!("mecha_shark_tiered_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let conv_a = tmp.join("conv-a").join(".system_generated").join("logs");
        fs::create_dir_all(&conv_a).unwrap();
        let log_a = conv_a.join("transcript.jsonl");
        fs::write(
            &log_a,
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"content\":\"초기 메시지입니다.\"}\n",
        )
        .unwrap();

        // 1. Initial seed records offset/mtime & puts recent log_a into hot_paths without emitting old messages
        let p1 = poll_transcripts_tiered(
            &tmp,
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            Vec::new(),
            None,
            false,
            true,
        );
        assert!(p1.initial_seeded);
        assert!(p1.events.is_empty(), "initial seed must not emit historical replies");
        assert!(p1.hot_paths.contains(&log_a));

        // 2. Append a new step; hot-only poll (do_full_scan = false) detects it via live byte offset
        std::thread::sleep(Duration::from_millis(30));
        fs::write(
            &log_a,
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"content\":\"초기 메시지입니다.\"}\n\
             {\"type\":\"PLANNER_RESPONSE\",\"step_index\":2,\"content\":\"새 응답이 도착했습니다.\"}\n",
        )
        .unwrap();

        let p2 = poll_transcripts_tiered(
            &tmp,
            p1.mtimes,
            p1.offsets,
            p1.pending_tools,
            p1.seen_keys,
            p1.hot_paths,
            None,
            p1.initial_seeded,
            false,
        );
        assert_eq!(p2.events.len(), 1, "hot-only poll must detect updated active transcript");
        assert_eq!(p2.events[0].0, log_a);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn uia_wake_never_misses_turn_activity() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let hub = StateHub::new();
        let stop = Arc::new(AtomicBool::new(false));
        let wakes = Arc::new(AtomicUsize::new(0));

        let h = Arc::clone(&hub);
        let s = Arc::clone(&stop);
        let w = Arc::clone(&wakes);
        let worker = std::thread::spawn(move || loop {
            h.wait_for_uia_turn();
            if s.load(Ordering::Acquire) {
                break;
            }
            h.mark_turn_ended();
            w.fetch_add(1, Ordering::SeqCst);
        });

        for expected in 1..=40 {
            hub.mark_turn_activity(true, false);
            let deadline = Instant::now() + Duration::from_secs(2);
            while wakes.load(Ordering::SeqCst) < expected {
                assert!(
                    Instant::now() < deadline,
                    "UIA Condvar missed wakeup at turn {expected} (wakes={})",
                    wakes.load(Ordering::SeqCst)
                );
                std::thread::yield_now();
            }
        }

        stop.store(true, Ordering::Release);
        hub.mark_turn_activity(true, false);
        worker.join().expect("uia worker should exit cleanly");
        assert_eq!(wakes.load(Ordering::SeqCst), 40);
    }

    #[test]
    fn read_latest_planner_step_stops_at_user_input() {
        let tmp = std::env::temp_dir().join(format!(
            "mecha_shark_user_input_guard_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        let file = tmp.join("transcript.jsonl");

        // Previous assistant reply followed by a brand-new USER_INPUT line (no new reply yet)
        let content = concat!(
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-01-01T00:00:00Z","content":"이전 응답입니다."}"#,
            "\n",
            r#"{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-01-01T00:05:00Z","content":"새 질문입니다."}"#,
            "\n"
        );
        fs::write(&file, content).unwrap();
        assert!(
            read_latest_planner_step(&file).is_none(),
            "must return None when USER_INPUT is newer than the last PLANNER_RESPONSE"
        );

        // Once the model writes a new PLANNER_RESPONSE after USER_INPUT, return it normally
        let content2 = format!(
            "{}{}\n",
            content,
            r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-01-01T00:05:02Z","content":"새 응답입니다."}"#
        );
        fs::write(&file, content2).unwrap();
        let latest = read_latest_planner_step(&file).expect("new reply must be returned");
        assert_eq!(
            latest.get("content").and_then(|v| v.as_str()),
            Some("새 응답입니다.")
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn watcher_final_reply_after_read_only_working_transitions_to_done() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            let hub = StateHub::new();
            let _ = hub.set_state("working", "watcher", "read_file", None, Some(300.0), "idle", "파일 확인 중...", Vec::new());
            assert_eq!(hub.snapshot().state, "working");

            hub.on_watcher_final_reply(
                "conv#2:ts:확인했습니다.".to_string(),
                vec!["파일을 확인했습니다. 이상 없습니다.".to_string()],
                None,
            );
            assert_eq!(hub.snapshot().state, "responding");
            // Wait past the 2.0s responding duration into `done` (3.8s)
            tokio::time::sleep(Duration::from_millis(2300)).await;
            assert_eq!(
                hub.snapshot().state,
                "done",
                "read-only watcher final reply must transition responding -> done instead of skipping straight to idle"
            );
        });
    }

    #[test]
    fn uia_final_after_already_announced_stream_transitions_to_done() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            let hub = StateHub::new();
            hub.mark_turn_activity(true, false);
            let msg = vec!["파일 내용을 확인했습니다. 수정할 부분은 없습니다.".to_string()];

            // First poll while streaming (`is_final = false`) announces the sentence
            hub.on_uia_stream_update(msg.clone(), false);
            assert_eq!(hub.snapshot().state, "responding");
            let seq_after_stream = hub.snapshot().seq;

            // Second poll when `Agent said` renders (`is_final = true`) with identical text
            // must NOT re-broadcast duplicate bubbles, but MUST upgrade timer to `done` (~1.4s)
            hub.on_uia_stream_update(msg, true);
            assert_eq!(hub.snapshot().seq, seq_after_stream, "must not re-emit duplicate bubbles");

            tokio::time::sleep(Duration::from_millis(1650)).await;
            assert_eq!(
                hub.snapshot().state,
                "done",
                "is_final UIA update with already-announced sentences must transition to done"
            );
        });
    }

    #[test]
    fn reply_key_normalizes_windows_unc_prefix_and_slashes() {
        let obj = json!({
            "step_index": 6,
            "created_at": "2026-12-23T10:07:16Z"
        });
        let plain = Path::new(r"C:\demo\antigravity\brain\abc\.system_generated\logs\transcript.jsonl");
        let unc = Path::new(r"\\?\C:\demo\antigravity\brain\abc\.system_generated\logs\transcript.jsonl");
        let fwd = Path::new("c:/demo/antigravity/brain/abc/.system_generated/logs/transcript.jsonl");

        let k_plain = build_reply_key(plain, &obj, "확인했습니다.");
        let k_unc = build_reply_key(unc, &obj, "확인했습니다.");
        let k_fwd = build_reply_key(fwd, &obj, "확인했습니다.");

        assert_eq!(k_plain, k_unc, "UNC \\\\?\\ prefix must normalize to the same reply key");
        assert_eq!(k_plain, k_fwd, "forward slashes and drive case must normalize identically");
    }

    #[test]
    fn transcript_event_detects_user_prompt_running_tools_and_all_tools_done_thinking() {
        let tmp = std::env::temp_dir().join(format!("mecha_shark_event_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let file = tmp.join("transcript.jsonl");

        // 1. User prompt -> UserPrompt (thinking)
        let s1 = "{\"step_index\":0,\"source\":\"USER_EXPLICIT\",\"type\":\"USER_INPUT\",\"status\":\"DONE\",\"created_at\":\"2026-12-23T10:00:00Z\",\"content\":\"확인해줘\"}\n";
        fs::write(&file, s1).unwrap();
        assert!(matches!(
            read_latest_transcript_event(&file),
            Some(TranscriptEvent::UserPrompt { .. })
        ));

        // 2. Model calls 2 tools, only 1 finished -> PlannerStep with all_tools_done = false (working)
        let s2 = format!(
            "{s1}\
             {{\"step_index\":1,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"created_at\":\"2026-12-23T10:00:01Z\",\"tool_calls\":[{{\"name\":\"read_file\"}},{{\"name\":\"read_file\"}}]}}\n\
             {{\"step_index\":2,\"source\":\"MODEL\",\"type\":\"GENERIC\",\"status\":\"DONE\",\"created_at\":\"2026-12-23T10:00:02Z\",\"content\":\"ok\"}}\n"
        );
        fs::write(&file, &s2).unwrap();
        match read_latest_transcript_event(&file) {
            Some(TranscriptEvent::PlannerStep { all_tools_done, .. }) => {
                assert!(!all_tools_done, "1 of 2 tools done must still be running (working)");
            }
            other => panic!("expected PlannerStep, got {other:?}"),
        }

        // 3. Second tool finishes -> PlannerStep with all_tools_done = true (thinking, never clobber back to working)
        let s3 = format!(
            "{s2}\
             {{\"step_index\":3,\"source\":\"MODEL\",\"type\":\"GENERIC\",\"status\":\"DONE\",\"created_at\":\"2026-12-23T10:00:02Z\",\"content\":\"ok2\"}}\n"
        );
        fs::write(&file, &s3).unwrap();
        match read_latest_transcript_event(&file) {
            Some(TranscriptEvent::PlannerStep { all_tools_done, .. }) => {
                assert!(all_tools_done, "2 of 2 tools done must signal thinking");
            }
            other => panic!("expected PlannerStep, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pre_invocation_preserves_recent_tool_error_and_post_invocation_without_fallback_preserves_thinking() {
        let hub = StateHub::new();
        let _ = hub
            .handle_post_json(&json!({
                "state": "error",
                "source": "hook:PostToolUse",
                "detail": "run_command error",
                "ttl": 2.5,
                "nextState": "thinking"
            }))
            .unwrap();
        // Immediate PreInvocation 10ms later must preserve the error flash while activating turn tracking
        let snap = hub
            .handle_post_json(&json!({
                "state": "thinking",
                "source": "hook:PreInvocation",
                "detail": "turn step 1",
                "syncReplyCursor": false,
                "ttl": 300.0,
                "nextState": "idle"
            }))
            .unwrap();
        assert_eq!(snap.state, "error");
        assert!(hub.uia_watch_status().active);

        // Once in thinking, PostInvocation without fallbackState must NOT clobber thinking -> working
        let _ = hub.set_state("thinking", "hook:PreInvocation", "step 2", None, Some(300.0), "idle", "", Vec::new());
        let snap2 = hub
            .handle_post_json(&json!({
                "state": "responding",
                "source": "hook:PostInvocation",
                "onlyIfNewReply": true,
                "ttl": 8.0,
                "nextState": "idle"
            }))
            .unwrap();
        assert_eq!(snap2.state, "thinking");
    }

    #[test]
    fn codex_rollout_parser_tracks_full_turn_lifecycle() {
        let tmp = std::env::temp_dir().join(format!("codex_rollout_parse_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("rollout-2026-12-25T00-00-00-test.jsonl");

        // 1. task_started -> UserPrompt (thinking)
        let l1 = r#"{"timestamp":"2026-12-25T00:00:01Z","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"t1"}}"#;
        fs::write(&file, format!("{l1}\n")).unwrap();
        assert!(matches!(read_latest_codex_event(&file), Some(CodexEvent::UserPrompt { .. })));

        // 2. AgentMessage commentary -> Commentary
        let l2 = r#"{"timestamp":"2026-12-25T00:00:02Z","ordinal":2,"type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"AgentMessage","id":"m1","phase":"commentary","content":[{"type":"Text","text":"폴더를 확인하겠습니다."}]}}}"#;
        fs::write(&file, format!("{l1}\n{l2}\n")).unwrap();
        assert!(matches!(read_latest_codex_event(&file), Some(CodexEvent::Commentary { .. })));

        // 3. custom_tool_call (exec with tools.web__run) without output -> ToolRunning (web__run)
        let l3 = r#"{"timestamp":"2026-12-25T00:00:03Z","ordinal":3,"type":"response_item","payload":{"type":"custom_tool_call","call_id":"c1","name":"exec","input":"await tools.web__run({search_query:[]});"}}"#;
        fs::write(&file, format!("{l1}\n{l2}\n{l3}\n")).unwrap();
        match read_latest_codex_event(&file) {
            Some(CodexEvent::ToolRunning { tool_name, .. }) => assert_eq!(tool_name, "web__run"),
            other => panic!("expected ToolRunning(web__run), got {other:?}"),
        }

        // 4. CommandExecution exit_code=1 + custom_tool_call_output -> ToolError
        let l4 = r#"{"timestamp":"2026-12-25T00:00:04Z","ordinal":4,"type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"CommandExecution","id":"e1","status":"completed","exit_code":1}}}"#;
        let l5 = r#"{"timestamp":"2026-12-25T00:00:04Z","ordinal":5,"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":[]}}"#;
        fs::write(&file, format!("{l1}\n{l2}\n{l3}\n{l4}\n{l5}\n")).unwrap();
        assert!(matches!(read_latest_codex_event(&file), Some(CodexEvent::ToolError { .. })));

        // 5. request_user_input_async -> WaitingInput with extracted question
        let l6 = r#"{"timestamp":"2026-12-25T00:00:05Z","ordinal":6,"type":"response_item","payload":{"type":"function_call","call_id":"c2","name":"request_user_input_async","arguments":"{\"questions\":[{\"title\":\"어떻게 진행할까요?\"}]}"}}"#;
        fs::write(&file, format!("{l1}\n{l2}\n{l3}\n{l4}\n{l5}\n{l6}\n")).unwrap();
        match read_latest_codex_event(&file) {
            Some(CodexEvent::WaitingInput { question, .. }) => {
                assert_eq!(question.as_deref(), Some("어떻게 진행할까요?"));
            }
            other => panic!("expected WaitingInput, got {other:?}"),
        }

        // 6. task_complete -> FinalReply
        let l7 = r#"{"timestamp":"2026-12-25T00:00:06Z","ordinal":7,"type":"event_msg","payload":{"type":"task_complete","turn_id":"t1","last_agent_message":"확인을 마쳤습니다."}}"#;
        fs::write(&file, format!("{l1}\n{l2}\n{l3}\n{l4}\n{l5}\n{l6}\n{l7}\n")).unwrap();
        match read_latest_codex_event(&file) {
            Some(CodexEvent::FinalReply { text, .. }) => assert_eq!(text, "확인을 마쳤습니다."),
            other => panic!("expected FinalReply, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn multi_agent_arbitration_protects_busy_agent_from_other_idle_and_allows_active_takeover() {
        let hub = StateHub::new();

        // 1. Antigravity becomes active (working)
        let _ = hub
            .set_state("working", "hook:PostToolUse", "read_file", None, Some(180.0), "idle", "파일 확인 중...", Vec::new())
            .unwrap();
        assert_eq!(hub.snapshot().state, "working");

        // 2. Codex sends passive SessionStart/SessionEnd (idle) -> MUST be ignored while Antigravity is busy
        let snap_after_codex_idle = hub
            .set_state("idle", "codex:hook:SessionStart", "codex session ready", None, None, "idle", "", Vec::new())
            .unwrap();
        assert_eq!(snap_after_codex_idle.state, "working");
        assert_eq!(snap_after_codex_idle.source, "hook:PostToolUse");

        // 3. Codex starts active work (UserPromptSubmit -> thinking) -> Last-Active-Wins takeover!
        let snap_codex_active = hub
            .set_state("thinking", "codex:hook:UserPromptSubmit", "codex prompt", None, Some(300.0), "idle", "", Vec::new())
            .unwrap();
        assert_eq!(snap_codex_active.state, "thinking");
        assert_eq!(snap_codex_active.source, "codex:hook:UserPromptSubmit");
        assert!(!hub.uia_watch_status().active, "Codex activity must not wake Antigravity UIA watcher");

        // 4. Antigravity sends passive SessionStart (idle) -> MUST be ignored while Codex is busy
        let snap_after_agy_idle = hub
            .set_state("idle", "hook:SessionStart", "session ready", None, None, "idle", "", Vec::new())
            .unwrap();
        assert_eq!(snap_after_agy_idle.state, "thinking");
        assert_eq!(snap_after_agy_idle.source, "codex:hook:UserPromptSubmit");

        // 5. Codex itself transitions to idle -> clears ownership cleanly while retaining last activeAgent
        let snap_codex_done = hub
            .set_state("idle", "codex:hook:Interrupt", "codex interrupted", None, None, "idle", "", Vec::new())
            .unwrap();
        assert_eq!(snap_codex_done.state, "idle");
        assert_eq!(snap_codex_done.active_agent.as_deref(), Some("codex"));
    }

    #[test]
    fn codex_incremental_poller_tracks_open_handle_appends_even_without_mtime_change() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!("codex_open_handle_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let day_dir = tmp.join("2026").join("12").join("25");
        fs::create_dir_all(&day_dir).unwrap();
        let file = day_dir.join("rollout-2026-12-25T01-21-47-live.jsonl");

        // 0. Seed empty sessions tree
        let p0 = poll_codex_rollouts_tiered(
            &tmp,
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            Vec::new(),
            None,
            false,
            true,
        );
        assert!(p0.events.is_empty());

        // 1. Keep a single write handle open across the entire turn (just like Codex Desktop App)
        let mut writer = fs::OpenOptions::new().create(true).write(true).open(&file).unwrap();
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:47Z","ordinal":1,"type":"event_msg","payload":{{"type":"task_started","turn_id":"t1"}}}}"#).unwrap();
        writer.flush().unwrap();

        let p1 = poll_codex_rollouts_tiered(&tmp, p0.mtimes, p0.offsets, p0.seen_keys, p0.hot_paths, None, true, true);
        assert_eq!(p1.events.len(), 1);
        assert!(matches!(p1.events[0].1, CodexEvent::UserPrompt { .. }));

        // 2. Append commentary on the SAME open handle -> must detect immediately on hot-only poll
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:52Z","ordinal":2,"type":"event_msg","payload":{{"type":"item_completed","turn_id":"t1","item":{{"type":"AgentMessage","id":"m1","phase":"commentary","content":[{{"type":"Text","text":"파일을 확인하겠습니다."}}]}}}}}}"#).unwrap();
        writer.flush().unwrap();

        let p2 = poll_codex_rollouts_tiered(&tmp, p1.mtimes, p1.offsets, p1.seen_keys, p1.hot_paths, None, true, false);
        assert_eq!(p2.events.len(), 1);
        assert!(matches!(p2.events[0].1, CodexEvent::Commentary { .. }));

        // 3. Append fast tool call + CommandExecution in the SAME burst -> must emit ToolRunning (working), NOT thinking
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:54Z","ordinal":3,"type":"response_item","payload":{{"type":"custom_tool_call","call_id":"c1","name":"exec","input":"await tools.exec_command({{cmd:\"Get-Content README.md\"}});"}}}}"#).unwrap();
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:55Z","ordinal":4,"type":"event_msg","payload":{{"type":"item_completed","turn_id":"t1","item":{{"type":"CommandExecution","id":"e1","command":["pwsh","-Command","Get-Content README.md"],"status":"completed","exit_code":0}}}}}}"#).unwrap();
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:55Z","ordinal":5,"type":"response_item","payload":{{"type":"custom_tool_call_output","call_id":"c1","output":[]}}}}"#).unwrap();
        writer.flush().unwrap();

        let p3 = poll_codex_rollouts_tiered(&tmp, p2.mtimes, p2.offsets, p2.seen_keys, p2.hot_paths, None, true, false);
        assert_eq!(p3.events.len(), 1);
        match &p3.events[0].1 {
            CodexEvent::ToolRunning { tool_name, .. } => assert_eq!(tool_name, "read_file"),
            other => panic!("expected ToolRunning(read_file), got {other:?}"),
        }

        // 4. Append task_complete on the SAME open handle -> must emit FinalReply (responding -> done -> idle)
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:23:58Z","ordinal":6,"type":"event_msg","payload":{{"type":"task_complete","turn_id":"t1","last_agent_message":"작업을 완료했습니다."}}}}"#).unwrap();
        writer.flush().unwrap();

        let p4 = poll_codex_rollouts_tiered(&tmp, p3.mtimes, p3.offsets, p3.seen_keys, p3.hot_paths, None, true, false);
        assert_eq!(p4.events.len(), 1);
        assert!(matches!(p4.events[0].1, CodexEvent::FinalReply { .. }));

        drop(writer);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_watcher_detects_appends_to_preexisting_thread_even_when_launched_mid_session() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!("codex_preexisting_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let day_dir = tmp.join("2026").join("12").join("25");
        fs::create_dir_all(&day_dir).unwrap();
        let file = day_dir.join("rollout-2026-12-25T01-21-47-existing.jsonl");

        // Pre-existing rollout already on disk before Agent Companion starts
        let mut writer = fs::OpenOptions::new().create(true).write(true).open(&file).unwrap();
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:21:47Z","ordinal":1,"type":"event_msg","payload":{{"type":"task_complete","turn_id":"t0","last_agent_message":"이전 턴 완료."}}}}"#).unwrap();
        writer.flush().unwrap();

        // Initial seed must put newest thread into hot_paths without emitting historical turn
        let p0 = poll_codex_rollouts_tiered(
            &tmp,
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            Vec::new(),
            None,
            false,
            true,
        );
        assert!(p0.events.is_empty());
        assert!(p0.hot_paths.contains(&file), "newest pre-existing thread must be seeded into hot_paths");

        // Simulate stale mtime (>30 min old) in map to mimic Windows NTFS frozen mtime on an open handle
        let mut stale_mtimes = p0.mtimes;
        stale_mtimes.insert(file.clone(), now_secs() - 1800.0);

        // User starts a new turn in the same open thread
        writeln!(writer, r#"{{"timestamp":"2026-12-25T01:40:00Z","ordinal":2,"type":"event_msg","payload":{{"type":"task_started","turn_id":"t1"}}}}"#).unwrap();
        writer.flush().unwrap();

        let p1 = poll_codex_rollouts_tiered(
            &tmp,
            stale_mtimes,
            p0.offsets,
            p0.seen_keys,
            p0.hot_paths,
            None,
            true,
            true,
        );
        assert_eq!(p1.events.len(), 1, "must detect append on top-N thread even with frozen stale mtime");
        assert!(matches!(p1.events[0].1, CodexEvent::UserPrompt { .. }));

        drop(writer);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn full_scan_preserves_hint_and_prevents_idle_responding_done_loop() {
        let tmp = std::env::temp_dir().join(format!("agy_hint_loop_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let logs = tmp.join("conv-loop").join(".system_generated").join("logs");
        fs::create_dir_all(&logs).unwrap();
        let compact = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");
        let line = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":7,\"created_at\":\"2026-12-25T12:00:00Z\",\"content\":\"작업이 모두 완료되었습니다.\"}\n";
        fs::write(&compact, line).unwrap();
        fs::write(&full, line).unwrap();

        // Seed with `transcript_full.jsonl` as the hook-provided active hint;
        // watcher canonicalizes it to sibling compact `transcript.jsonl` (single-file watch, zero duplicates).
        let p0 = poll_transcripts_tiered(
            &tmp,
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            Vec::new(),
            Some(full.clone()),
            false,
            true,
        );
        assert!(p0.events.is_empty());
        assert!(p0.mtimes.contains_key(&compact), "initial full scan must retain canonical compact transcript");
        assert!(!p0.mtimes.contains_key(&full), "must not dual-watch transcript_full.jsonl alongside transcript.jsonl");

        // Subsequent periodic full scan must NOT evict the canonical transcript or emit duplicates
        let p1 = poll_transcripts_tiered(
            &tmp,
            p0.mtimes,
            p0.offsets,
            p0.pending_tools,
            p0.seen_keys,
            p0.hot_paths,
            Some(full.clone()),
            true,
            true,
        );
        assert!(p1.events.is_empty());
        assert!(p1.mtimes.contains_key(&compact), "periodic full scan must retain canonical compact transcript");

        // Next hot-path poll must emit ZERO duplicate events
        let p2 = poll_transcripts_tiered(
            &tmp,
            p1.mtimes,
            p1.offsets,
            p1.pending_tools,
            p1.seen_keys,
            p1.hot_paths,
            Some(full.clone()),
            true,
            false,
        );
        assert!(p2.events.is_empty(), "must not re-emit final reply after full scan");

        // Even if on_watcher_final_reply is invoked again with the same reply key while idle, it must stay idle
        assert_eq!(
            normalize_transcript_key_path(&compact),
            normalize_transcript_key_path(&full),
            "compact and full transcript paths must normalize to the same reply key"
        );
        let hub = StateHub::new();
        let key = format!("{}#7:2026-12-25T12:00:00Z:작업이 모두 완료되었습니다.", normalize_transcript_key_path(&full));
        hub.record_announced_reply_key(key.clone());
        let _ = hub.set_state("idle", "auto-decay", "", None, None, "idle", "", Vec::new());
        hub.on_watcher_final_reply(key, vec!["작업이 모두 완료되었습니다.".to_string()], None);
        assert_eq!(hub.snapshot().state, "idle", "already-announced reply must not re-enter responding/done from idle");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn agy_incremental_poller_tracks_open_handle_appends_and_deduplicates_full_hint() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!("agy_open_handle_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let logs = tmp.join("conv-live").join(".system_generated").join("logs");
        fs::create_dir_all(&logs).unwrap();
        let compact = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");
        fs::write(&full, "").unwrap();

        let mut writer = fs::OpenOptions::new().create(true).write(true).open(&compact).unwrap();
        writeln!(
            writer,
            r#"{{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T07:00:00Z","content":"이전 질문"}}"#
        )
        .unwrap();
        writer.flush().unwrap();

        let p0 = poll_transcripts_tiered(
            &tmp,
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            HashMap::new(),
            Vec::new(),
            Some(full.clone()),
            false,
            true,
        );
        assert!(p0.events.is_empty());

        // Append PLANNER_RESPONSE (2 tool calls) on the SAME open handle -> single PlannerStep (no duplicate from `full`)
        writeln!(
            writer,
            r#"{{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T07:00:01Z","tool_calls":[{{"name":"read_file"}},{{"name":"run_command"}}]}}"#
        )
        .unwrap();
        writer.flush().unwrap();
        // Also write to `transcript_full.jsonl` to confirm it never causes a second event
        fs::write(
            &full,
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T07:00:01Z","tool_calls":[{"name":"read_file"},{"name":"run_command"}]}"#,
        )
        .unwrap();

        let p1 = poll_transcripts_tiered(
            &tmp,
            p0.mtimes,
            p0.offsets,
            p0.pending_tools,
            p0.seen_keys,
            p0.hot_paths,
            Some(full.clone()),
            true,
            false,
        );
        assert_eq!(p1.events.len(), 1, "must emit exactly 1 event even when both compact & full updated");
        assert!(matches!(p1.events[0].1, TranscriptEvent::PlannerStep { all_tools_done: false, .. }));

        // Append tool 1 ERROR -> emits ToolError AND decrements pending_tools from 2 to 1
        writeln!(
            writer,
            r#"{{"step_index":2,"source":"MODEL","type":"GENERIC","status":"ERROR","created_at":"2026-12-25T07:00:02Z","content":"file not found"}}"#
        )
        .unwrap();
        writer.flush().unwrap();

        let p2 = poll_transcripts_tiered(
            &tmp,
            p1.mtimes,
            p1.offsets,
            p1.pending_tools,
            p1.seen_keys,
            p1.hot_paths,
            Some(full.clone()),
            true,
            false,
        );
        assert_eq!(p2.events.len(), 1);
        assert!(matches!(p2.events[0].1, TranscriptEvent::ToolError { .. }));

        // Append tool 2 DONE -> pending_tools reaches 0 -> emits AllToolsDone (thinking), never stuck working
        writeln!(
            writer,
            r#"{{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-25T07:00:03Z","content":"ok"}}"#
        )
        .unwrap();
        writer.flush().unwrap();

        let p3 = poll_transcripts_tiered(
            &tmp,
            p2.mtimes,
            p2.offsets,
            p2.pending_tools,
            p2.seen_keys,
            p2.hot_paths,
            Some(full.clone()),
            true,
            false,
        );
        assert_eq!(p3.events.len(), 1);
        assert!(matches!(p3.events[0].1, TranscriptEvent::AllToolsDone { .. }));

        // Append text-only final reply -> PlannerStep with no tools (final reply)
        writeln!(
            writer,
            r#"{{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-25T07:00:04Z","content":"모든 확인을 완료했습니다."}}"#
        )
        .unwrap();
        writer.flush().unwrap();

        let p4 = poll_transcripts_tiered(
            &tmp,
            p3.mtimes,
            p3.offsets,
            p3.pending_tools,
            p3.seen_keys,
            p3.hot_paths,
            Some(full.clone()),
            true,
            false,
        );
        assert_eq!(p4.events.len(), 1);
        assert!(matches!(p4.events[0].1, TranscriptEvent::PlannerStep { all_tools_done: false, .. }));

        drop(writer);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn explicit_missing_transcript_path_never_falls_back_to_global_scan() {
        let missing = std::env::temp_dir().join("nonexistent_agy_turn0_transcript_999999.jsonl");
        assert!(
            extract_latest_reply_info(Some(&missing.to_string_lossy()), 3, 96, 240.0, true).is_none(),
            "explicit Turn-0 missing transcriptPath must return None immediately without global disk scan"
        );
    }

    #[test]
    fn new_turn_user_input_never_replays_previous_reply_or_jumps_to_done() {
        let raw_after_prompt = "\
{\"step_index\":10,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"created_at\":\"2026-12-29T09:15:40Z\",\"content\":\"이전 턴의 완료 응답입니다.\"}\n\
{\"step_index\":11,\"source\":\"USER_EXPLICIT\",\"type\":\"USER_INPUT\",\"status\":\"DONE\",\"created_at\":\"2026-12-29T13:10:12Z\",\"content\":\"새 질문입니다\"}\n\
{\"step_index\":12,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"CANCELED\",\"created_at\":\"2026-12-29T13:10:13Z\",\"content\":\"취소된 초안\"}\n";

        assert!(
            parse_latest_reply_from_raw(raw_after_prompt, "conv", 3, 96, true).is_none(),
            "stop_at_user_input=true must never walk past USER_INPUT to return the previous turn's reply"
        );
        let prev = parse_latest_reply_from_raw(raw_after_prompt, "conv", 3, 96, false)
            .expect("stop_at_user_input=false still resolves pre-turn key for cursor sync");
        assert!(prev.1[0].contains("이전 턴의 완료 응답"));

        // Stale pre-turn reply key must NEVER transition an active `thinking` turn to `done`
        let hub = StateHub::new();
        let _ = hub.handle_post_json(&json!({
            "state": "thinking",
            "source": "hook:PreInvocation",
            "detail": "turn step 1",
            "syncReplyCursor": false,
            "ttl": 300.0,
            "nextState": "idle"
        }));
        {
            let mut g = hub.lock_inner();
            g.turn_start_reply_key = Some(prev.0.clone());
            g.last_reply_key = Some(prev.0.clone());
        }
        assert!(hub.uia_watch_status().active, "PreInvocation from inactive must start new turn even if inv != 0");
        let epoch_after_first = hub.uia_watch_status().turn_epoch;
        assert!(epoch_after_first >= 1);

        hub.on_watcher_final_reply(prev.0, prev.1, None);
        assert_eq!(
            hub.snapshot().state,
            "thinking",
            "pre-turn reply key must never flip active thinking turn into done or replay bubbles"
        );
        assert!(hub.snapshot().bubbles.is_empty());
    }
}
