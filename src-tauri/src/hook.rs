use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

const HOOK_KEY: &str = "agent-companion-status";
const LEGACY_HOOK_KEY: &str = "mecha-shark-status";
const CODEX_HOOK_ARG: &str = "--hook-codex";

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn global_hooks_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".gemini").join("config").join("hooks.json"))
}

pub fn codex_hooks_path() -> Option<PathBuf> {
    if let Some(codex_home) = std::env::var_os("CODEX_HOME") {
        let p = PathBuf::from(codex_home);
        if !p.as_os_str().is_empty() {
            return Some(p.join("hooks.json"));
        }
    }
    home_dir().map(|h| h.join(".codex").join("hooks.json"))
}

fn handler_is_codex_companion(h: &Value) -> bool {
    for key in ["command", "commandWindows", "command_windows"] {
        if let Some(cmd) = h.get(key).and_then(|v| v.as_str()) {
            if cmd.contains(CODEX_HOOK_ARG) {
                return true;
            }
        }
    }
    false
}

fn event_groups_contain_codex_companion(groups: &Value) -> bool {
    let Some(arr) = groups.as_array() else {
        return false;
    };
    arr.iter().any(|group| {
        if handler_is_codex_companion(group) {
            return true;
        }
        group
            .get("hooks")
            .and_then(|v| v.as_array())
            .map(|hs| hs.iter().any(handler_is_codex_companion))
            .unwrap_or(false)
    })
}

pub fn is_codex_hook_installed() -> bool {
    let Some(path) = codex_hooks_path() else {
        return false;
    };
    is_codex_hook_installed_at(&path)
}

fn is_codex_hook_installed_at(path: &std::path::Path) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return false;
    };
    let hooks_obj = val
        .get("hooks")
        .and_then(|v| v.as_object())
        .or_else(|| val.as_object());
    let Some(map) = hooks_obj else {
        return false;
    };
    map.values().any(event_groups_contain_codex_companion)
}

fn strip_codex_companion_from_event_list(list: &mut Vec<Value>) {
    list.retain_mut(|group| {
        if handler_is_codex_companion(group) {
            return false;
        }
        if let Some(hs) = group.get_mut("hooks").and_then(|v| v.as_array_mut()) {
            hs.retain(|h| !handler_is_codex_companion(h));
            return !hs.is_empty();
        }
        true
    });
}

fn format_exe_command_path(exe: &std::path::Path) -> String {
    let raw = exe.to_string_lossy();
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };
    stripped.replace('\\', "/")
}

fn write_json_atomic(path: &std::path::Path, rendered: &str, label: &str) -> Result<(), String> {
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(".tmp");
    let tmp_path = PathBuf::from(tmp);
    fs::write(&tmp_path, rendered).map_err(|e| format!("Failed to write temp {label}: {e}"))?;
    if fs::rename(&tmp_path, path).is_err() {
        fs::copy(&tmp_path, path).map_err(|e| format!("Failed to write {label}: {e}"))?;
        let _ = fs::remove_file(&tmp_path);
    }
    Ok(())
}

fn parse_json_object_file(
    raw: &str,
    label: &str,
) -> Result<serde_json::Map<String, Value>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(serde_json::Map::new());
    }
    let val = serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("Invalid JSON in {label}: {e}"))?;
    val.as_object()
        .cloned()
        .ok_or_else(|| format!("Expected top-level JSON object in {label}"))
}

fn install_codex_hook_at(path: &std::path::Path, cmd: &str) -> Result<String, String> {
    let mut root = if path.exists() {
        let raw = fs::read_to_string(path).map_err(|e| format!("Failed to read Codex hooks.json: {e}"))?;
        parse_json_object_file(&raw, "Codex hooks.json")?
    } else {
        serde_json::Map::new()
    };

    let mut hooks_map = root
        .get("hooks")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    // Remove any previous Agent Companion entries before inserting fresh ones (idempotent)
    let event_specs: &[(&str, u64)] = &[
        ("SessionStart", 5),
        ("UserPromptSubmit", 5),
        ("PreToolUse", 5),
        ("PermissionRequest", 5),
        ("PostToolUse", 5),
        ("Stop", 5),
        ("Interrupt", 2),
        ("SessionEnd", 2),
    ];

    for (ev_name, timeout_sec) in event_specs {
        let mut entries = hooks_map
            .get(*ev_name)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        strip_codex_companion_from_event_list(&mut entries);
        entries.push(json!({
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "commandWindows": cmd,
                    "timeout": timeout_sec,
                    "async": true
                }
            ]
        }));
        hooks_map.insert((*ev_name).to_string(), Value::Array(entries));
    }

    root.insert("hooks".to_string(), Value::Object(hooks_map));

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create Codex config dir: {e}"))?;
    }
    if path.exists() {
        let mut bak = path.as_os_str().to_os_string();
        bak.push(".bak");
        let _ = fs::copy(path, bak);
    }

    let rendered = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed to serialize Codex hooks.json: {e}"))?
        + "\n";
    write_json_atomic(path, &rendered, "Codex hooks.json")?;

    Ok("Codex 전역 훅 설치 완료 (~/.codex/hooks.json)".to_string())
}

fn strip_codex_from_map(map: &mut serde_json::Map<String, Value>) -> bool {
    let mut removed_any = false;
    let mut empty_events = Vec::new();
    for (ev, val) in map.iter_mut() {
        if let Some(arr) = val.as_array_mut() {
            let before = arr.len();
            strip_codex_companion_from_event_list(arr);
            if arr.len() != before {
                removed_any = true;
            }
            if arr.is_empty() {
                empty_events.push(ev.clone());
            }
        }
    }
    for ev in empty_events {
        map.remove(&ev);
    }
    removed_any
}

fn uninstall_codex_hook_at(path: &std::path::Path) -> Result<String, String> {
    if !path.exists() {
        return Ok("설치된 Codex 전역 훅이 없습니다.".to_string());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("Failed to read Codex hooks.json: {e}"))?;
    if raw.trim().is_empty() {
        return Ok("설치된 Codex 전역 훅이 없습니다.".to_string());
    }
    let mut root = parse_json_object_file(&raw, "Codex hooks.json")?;

    let mut removed_any = false;
    if let Some(hooks_obj) = root.get_mut("hooks").and_then(|v| v.as_object_mut()) {
        if strip_codex_from_map(hooks_obj) {
            removed_any = true;
        }
    }
    if strip_codex_from_map(&mut root) {
        removed_any = true;
    }

    if !removed_any {
        return Ok("설치된 Codex 전역 훅이 없습니다.".to_string());
    }

    let mut bak = path.as_os_str().to_os_string();
    bak.push(".bak");
    let _ = fs::copy(path, bak);

    let rendered = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed to serialize Codex hooks.json: {e}"))?
        + "\n";
    write_json_atomic(path, &rendered, "Codex hooks.json")?;

    Ok("Codex 전역 훅을 제거했습니다.".to_string())
}

pub fn install_codex_hook() -> Result<String, String> {
    let path = codex_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    let exe = std::env::current_exe().map_err(|e| format!("Failed to locate executable: {e}"))?;
    let exe_str = format_exe_command_path(&exe);
    let cmd = format!("\"{}\" {}", exe_str, CODEX_HOOK_ARG);
    install_codex_hook_at(&path, &cmd)
}

pub fn uninstall_codex_hook() -> Result<String, String> {
    let path = codex_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    uninstall_codex_hook_at(&path)
}

pub fn is_global_hook_installed() -> bool {
    let Some(path) = global_hooks_path() else {
        return false;
    };
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return false;
    };
    val.as_object()
        .and_then(|m| m.get(HOOK_KEY))
        .is_some()
}

pub fn install_global_hook() -> Result<String, String> {
    let path = global_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    let exe = std::env::current_exe().map_err(|e| format!("Failed to locate executable: {e}"))?;
    let exe_str = format_exe_command_path(&exe);
    let cmd = format!("\"{}\" --hook", exe_str);

    let mut root = if path.exists() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("Failed to read hooks.json: {e}"))?;
        parse_json_object_file(&raw, "hooks.json")?
    } else {
        serde_json::Map::new()
    };

    let handler = json!({
        "type": "command",
        "command": cmd,
        "timeout": 5
    });

    root.remove(LEGACY_HOOK_KEY);
    root.insert(
        HOOK_KEY.to_string(),
        json!({
            "enabled": true,
            "SessionStart": [handler.clone()],
            "PreInvocation": [handler.clone()],
            "PostToolUse": [{"matcher": "*", "hooks": [handler.clone()]}],
            "PostInvocation": [handler.clone()],
            "Stop": [handler]
        }),
    );

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {e}"))?;
    }
    if path.exists() {
        let mut bak = path.as_os_str().to_os_string();
        bak.push(".bak");
        let _ = fs::copy(&path, bak);
    }

    let rendered = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed to serialize hooks.json: {e}"))?
        + "\n";
    write_json_atomic(&path, &rendered, "hooks.json")?;

    Ok(format!("Antigravity 전역 훅 설치 완료 (~/.gemini/config/hooks.json)"))
}

pub fn uninstall_global_hook() -> Result<String, String> {
    let path = global_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    if !path.exists() {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Failed to read hooks.json: {e}"))?;
    if raw.trim().is_empty() {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }
    let mut root = parse_json_object_file(&raw, "hooks.json")?;

    let removed_new = root.remove(HOOK_KEY).is_some();
    let removed_legacy = root.remove(LEGACY_HOOK_KEY).is_some();
    if !removed_new && !removed_legacy {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }

    let mut bak = path.as_os_str().to_os_string();
    bak.push(".bak");
    let _ = fs::copy(&path, bak);

    let rendered = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed to serialize hooks.json: {e}"))?
        + "\n";
    write_json_atomic(&path, &rendered, "hooks.json")?;

    Ok("Antigravity 전역 훅을 제거했습니다.".to_string())
}

pub fn tool_bubble(tool_name: &str) -> String {
    match tool_name {
        "read_file" | "view_file" | "Read" | "view_image" => "파일 확인 중...".to_string(),
        "edit_file" | "replace_file_content" | "multi_replace_file_content" | "apply_patch" | "Edit" => {
            "파일 수정 중...".to_string()
        }
        "write_file" | "Write" => "파일 작성 중...".to_string(),
        "run_command" | "exec" | "exec_command" | "shell" | "Bash" | "write_stdin" => {
            "명령 실행 중...".to_string()
        }
        "search_web" | "web__run" | "web.search" | "web_search" | "WebSearch" | "WebFetch" => {
            "웹 검색 중...".to_string()
        }
        "grep_search" | "Grep" => "코드 검색 중...".to_string(),
        "find_by_name" | "Glob" => "파일 탐색 중...".to_string(),
        "list_dir" => "폴더 확인 중...".to_string(),
        "invoke_subagent" | "spawn_agent" | "followup_task" | "wait_agent" => {
            "서브에이전트 작업 중...".to_string()
        }
        "update_steps" => "진행 단계 업데이트 중...".to_string(),
        "update_focus" => "작업 진행 중...".to_string(),
        "clock__sleep" | "sleep" | "wait" => "작업 대기 중...".to_string(),
        other => format!("{other} 실행 중..."),
    }
}

fn resolve_transcript_path(event: &Value) -> String {
    for key in ["transcriptPath", "transcript_path"] {
        if let Some(s) = event.get(key).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    let conv_id = event
        .get("conversationId")
        .or_else(|| event.get("conversation_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
    if !conv_id.is_empty()
        && conv_id.len() <= 128
        && conv_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        if let Some(home) = home_dir() {
            let cand = home
                .join(".gemini")
                .join("antigravity")
                .join("brain")
                .join(conv_id)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            return cand.to_string_lossy().to_string();
        }
    }
    String::new()
}

fn extract_inline_reply(event: &Value) -> String {
    for key in [
        "last_assistant_message",
        "last_agent_message",
        "lastAssistantMessage",
        "response",
        "assistantMessage",
        "outputText",
        "message",
        "text",
        "content",
    ] {
        if let Some(val) = event.get(key) {
            if let Some(s) = val.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return t.chars().take(1200).collect();
                }
            } else if let Some(arr) = val.as_array() {
                let mut parts = Vec::new();
                for item in arr {
                    if let Some(s) = item.as_str() {
                        let t = s.trim();
                        if !t.is_empty() {
                            parts.push(t.to_string());
                        }
                    } else if let Some(nested) = item
                        .get("text")
                        .or_else(|| item.get("content"))
                        .and_then(|v| v.as_str())
                    {
                        let t = nested.trim();
                        if !t.is_empty() {
                            parts.push(t.to_string());
                        }
                    }
                }
                if !parts.is_empty() {
                    return parts.join("\n").chars().take(1200).collect();
                }
            } else if let Some(obj) = val.as_object() {
                if let Some(nested) = obj
                    .get("text")
                    .or_else(|| obj.get("content"))
                    .and_then(|v| v.as_str())
                {
                    let t = nested.trim();
                    if !t.is_empty() {
                        return t.chars().take(1200).collect();
                    }
                }
            }
        }
    }
    String::new()
}

fn is_truthy_error(val: &Value) -> bool {
    match val {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(arr) => arr.iter().any(is_truthy_error),
        Value::Object(map) => map.values().any(is_truthy_error),
    }
}

fn extract_error_text(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { None } else { Some(t.to_string()) }
        }
        Value::Object(map) => {
            for key in ["message", "error", "detail", "reason", "code"] {
                if let Some(v) = map.get(key) {
                    if let Some(s) = extract_error_text(v) {
                        return Some(s);
                    }
                }
            }
            if is_truthy_error(val) {
                Some(val.to_string())
            } else {
                None
            }
        }
        v if is_truthy_error(v) => Some(v.to_string()),
        _ => None,
    }
}

fn map_event(event: &Value) -> (Option<Value>, Value) {
    let hook_name = event
        .get("hookEventName")
        .or_else(|| event.get("hook_event_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let transcript_path = resolve_transcript_path(event);
    let inline_reply = extract_inline_reply(event);

    match hook_name {
        "SessionStart" => (
            Some(json!({
                "state": "idle",
                "source": "hook:SessionStart",
                "detail": "session ready",
                "transcriptPath": transcript_path
            })),
            json!({}),
        ),
        "PreInvocation" => {
            let inv = event
                .get("invocationNum")
                .or_else(|| event.get("invocation_num"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            (
                Some(json!({
                    "state": "thinking",
                    "source": "hook:PreInvocation",
                    "detail": format!("turn step {inv}"),
                    "transcriptPath": transcript_path,
                    "syncReplyCursor": inv == 0,
                    "ttl": 300.0,
                    "nextState": "idle"
                })),
                json!({}),
            )
        }
        "PostToolUse" => {
            let tool_name = event
                .get("toolCall")
                .or_else(|| event.get("tool_call"))
                .and_then(|tc| tc.get("name"))
                .or_else(|| event.get("toolName"))
                .or_else(|| event.get("tool_name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("tool");
            let has_err = event.get("error").map(is_truthy_error).unwrap_or(false);
            if has_err {
                (
                    Some(json!({
                        "state": "error",
                        "source": "hook:PostToolUse",
                        "detail": format!("{tool_name} error"),
                        "bubble": format!("{tool_name} 오류 발생"),
                        "transcriptPath": transcript_path,
                        "ttl": 2.5,
                        "nextState": "thinking"
                    })),
                    json!({}),
                )
            } else if matches!(tool_name, "ask_question" | "request_review") {
                (
                    Some(json!({
                        "state": "thinking",
                        "source": "hook:PostToolUse",
                        "detail": "user answered",
                        "transcriptPath": transcript_path,
                        "ttl": 300.0,
                        "nextState": "idle"
                    })),
                    json!({}),
                )
            } else if matches!(tool_name, "update_focus" | "update_steps") {
                (None, json!({}))
            } else {
                (
                    Some(json!({
                        "state": "working",
                        "source": "hook:PostToolUse",
                        "detail": tool_name,
                        "bubble": tool_bubble(tool_name),
                        "transcriptPath": transcript_path,
                        "ttl": 180.0,
                        "nextState": "idle"
                    })),
                    json!({}),
                )
            }
        }
        "PostInvocation" => {
            // PostInvocation runs AFTER tool calls finish; only emit `responding` when a brand-new
            // visible reply exists, and otherwise preserve the current state (never clobbering
            // `thinking` / `waiting` / `error` with `working` or arming a premature 3.5s -> idle TTL).
            let mut payload = json!({
                "state": "responding",
                "source": "hook:PostInvocation",
                "detail": "responding",
                "transcriptPath": transcript_path,
                "onlyIfNewReply": true,
                "ttl": 8.0,
                "nextState": "idle"
            });
            if !inline_reply.is_empty() {
                payload["replyText"] = json!(inline_reply);
            }
            (Some(payload), json!({}))
        }
        "Stop" => {
            let reason = event
                .get("terminationReason")
                .or_else(|| event.get("termination_reason"))
                .and_then(|v| v.as_str())
                .unwrap_or("NO_TOOL_CALL");
            let err_val = event.get("error").filter(|v| is_truthy_error(v));

            let payload = if reason == "ERROR" || err_val.is_some() {
                let detail_str = err_val
                    .and_then(extract_error_text)
                    .unwrap_or_else(|| reason.to_string());
                let detail: String = detail_str.chars().take(80).collect();
                json!({
                    "state": "error",
                    "source": "hook:Stop",
                    "detail": detail,
                    "bubble": "작업 중 오류가 발생했습니다.",
                    "ttl": 6.0,
                    "nextState": "idle"
                })
            } else if reason == "USER_CANCELED" {
                json!({
                    "state": "idle",
                    "source": "hook:Stop",
                    "detail": "canceled"
                })
            } else {
                let mut p = json!({
                    "source": "hook:Stop",
                    "transcriptPath": transcript_path,
                    "sequence": [
                        {
                            "state": "responding",
                            "duration": 2.0,
                            "minDuration": 1.4,
                            "detail": "replying",
                            "extractBubble": true
                        },
                        { "state": "done", "duration": 3.8, "detail": "done" },
                        { "state": "idle", "detail": "" }
                    ]
                });
                if !inline_reply.is_empty() {
                    p["replyText"] = json!(inline_reply);
                }
                p
            };
            (Some(payload), json!({ "decision": "stop" }))
        }
        _ => (None, json!({})),
    }
}

#[cfg(windows)]
fn is_companion_instance_running() -> bool {
    use windows::core::w;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};

    unsafe {
        match OpenMutexW(
            SYNCHRONIZATION_SYNCHRONIZE,
            false,
            w!("Local\\AgentCompanion_SingleInstance_v1"),
        ) {
            Ok(h) => {
                let _ = CloseHandle(h);
                true
            }
            Err(_) => false,
        }
    }
}

#[cfg(not(windows))]
fn is_companion_instance_running() -> bool {
    true
}

fn post_to_bridge(payload: &Value) {
    let body = match serde_json::to_vec(payload) {
        Ok(b) => b,
        Err(_) => return,
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], 8765));
    // Fast-fail in 15ms when Agent Companion is not running (avoids 350ms hook stall on every tool call),
    // while still connecting cleanly if the Python fallback server is listening on 8765.
    let timeout = if is_companion_instance_running() {
        Duration::from_millis(350)
    } else {
        Duration::from_millis(15)
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));

    let req = format!(
        "POST /api/state HTTP/1.1\r\nHost: 127.0.0.1:8765\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return;
    }
    if stream.write_all(&body).is_err() {
        return;
    }
    let _ = stream.flush();
    let mut discard = [0u8; 256];
    let _ = stream.read(&mut discard);
}

fn extract_codex_tool_name(event: &Value) -> String {
    let raw = event
        .get("tool_name")
        .or_else(|| event.get("toolName"))
        .or_else(|| event.get("tool_call").and_then(|tc| tc.get("name")))
        .or_else(|| event.get("toolCall").and_then(|tc| tc.get("name")))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("tool");

    if raw == "exec" {
        if let Some(input_str) = event
            .get("tool_input")
            .or_else(|| event.get("toolInput"))
            .and_then(|v| v.as_str().or_else(|| v.get("input").and_then(|s| s.as_str())))
        {
            if input_str.contains("tools.web__run") {
                return "web__run".to_string();
            }
            if input_str.contains("tools.apply_patch") {
                return "apply_patch".to_string();
            }
            if input_str.contains("tools.view_image") {
                return "view_image".to_string();
            }
            if input_str.contains("Get-Content") || input_str.contains("Get-ChildItem") {
                return "read_file".to_string();
            }
            if input_str.contains("Select-String") || input_str.contains("rg ") {
                return "grep_search".to_string();
            }
        }
    }
    raw.to_string()
}

fn codex_tool_has_error(event: &Value) -> bool {
    if event.get("error").map(is_truthy_error).unwrap_or(false) {
        return true;
    }
    if let Some(resp) = event.get("tool_response").or_else(|| event.get("toolResponse")) {
        if resp.get("isError").and_then(|v| v.as_bool()) == Some(true)
            || resp.get("is_error").and_then(|v| v.as_bool()) == Some(true)
        {
            return true;
        }
        if let Some(code) = resp
            .get("exit_code")
            .or_else(|| resp.get("exitCode"))
            .and_then(|v| v.as_i64())
        {
            if code != 0 {
                return true;
            }
        }
        if resp.get("error").map(is_truthy_error).unwrap_or(false) {
            return true;
        }
    }
    false
}

fn map_codex_event(event: &Value) -> (Option<Value>, Value) {
    let hook_name = event
        .get("hook_event_name")
        .or_else(|| event.get("hookEventName"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let transcript_path = resolve_transcript_path(event);
    let inline_reply = extract_inline_reply(event);

    match hook_name {
        "SessionStart" => (
            Some(json!({
                "state": "idle",
                "source": "codex:hook:SessionStart",
                "detail": "codex session ready",
                "transcriptPath": transcript_path
            })),
            json!({}),
        ),
        "SessionEnd" => (
            Some(json!({
                "state": "idle",
                "source": "codex:hook:SessionEnd",
                "detail": "codex session ended"
            })),
            json!({}),
        ),
        "Interrupt" => (
            Some(json!({
                "state": "idle",
                "source": "codex:hook:Interrupt",
                "detail": "codex interrupted"
            })),
            json!({}),
        ),
        "UserPromptSubmit" => (
            Some(json!({
                "state": "thinking",
                "source": "codex:hook:UserPromptSubmit",
                "detail": "codex prompt",
                "transcriptPath": transcript_path,
                "syncReplyCursor": true,
                "ttl": 300.0,
                "nextState": "idle"
            })),
            json!({}),
        ),
        "PermissionRequest" => {
            let tool_name = extract_codex_tool_name(event);
            (
                Some(json!({
                    "state": "waiting",
                    "source": "codex:hook:PermissionRequest",
                    "detail": format!("codex approval: {tool_name}"),
                    "bubble": "권한 승인을 기다리고 있어요!",
                    "transcriptPath": transcript_path,
                    "ttl": 300.0,
                    "nextState": "idle"
                })),
                json!({}),
            )
        }
        "PreToolUse" => {
            let tool_name = extract_codex_tool_name(event);
            if matches!(
                tool_name.as_str(),
                "request_user_input_async" | "message_user" | "request_permissions"
            ) {
                return (
                    Some(json!({
                        "state": "waiting",
                        "source": "codex:hook:PreToolUse",
                        "detail": tool_name,
                        "bubble": "확인을 기다리고 있어요!",
                        "transcriptPath": transcript_path,
                        "ttl": 300.0,
                        "nextState": "idle"
                    })),
                    json!({}),
                );
            }
            (
                Some(json!({
                    "state": "working",
                    "source": "codex:hook:PreToolUse",
                    "detail": tool_name,
                    "bubble": tool_bubble(&tool_name),
                    "transcriptPath": transcript_path,
                    "ttl": 180.0,
                    "nextState": "idle"
                })),
                json!({}),
            )
        }
        "PostToolUse" => {
            let tool_name = extract_codex_tool_name(event);
            if codex_tool_has_error(event) {
                return (
                    Some(json!({
                        "state": "error",
                        "source": "codex:hook:PostToolUse",
                        "detail": format!("{tool_name} error"),
                        "bubble": format!("{tool_name} 오류 발생"),
                        "transcriptPath": transcript_path,
                        "ttl": 2.5,
                        "nextState": "thinking"
                    })),
                    json!({}),
                );
            }
            if matches!(
                tool_name.as_str(),
                "request_user_input_async" | "message_user" | "request_permissions"
            ) {
                return (
                    Some(json!({
                        "state": "thinking",
                        "source": "codex:hook:PostToolUse",
                        "detail": "codex user answered",
                        "transcriptPath": transcript_path,
                        "ttl": 300.0,
                        "nextState": "idle"
                    })),
                    json!({}),
                );
            }
            (
                Some(json!({
                    "state": "thinking",
                    "source": "codex:hook:PostToolUse",
                    "detail": format!("{tool_name} done"),
                    "transcriptPath": transcript_path,
                    "ttl": 300.0,
                    "nextState": "idle"
                })),
                json!({}),
            )
        }
        "Stop" => {
            let reason = event
                .get("stop_reason")
                .or_else(|| event.get("stopReason"))
                .or_else(|| event.get("termination_reason"))
                .or_else(|| event.get("terminationReason"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let err_val = event.get("error").filter(|v| is_truthy_error(v));
            let reason_upper = reason.to_ascii_uppercase();

            let payload = if reason_upper == "ERROR" || reason_upper == "FAILED" || err_val.is_some() {
                let detail_str = err_val
                    .and_then(extract_error_text)
                    .unwrap_or_else(|| if reason.is_empty() { "error".to_string() } else { reason.to_string() });
                let detail: String = detail_str.chars().take(80).collect();
                json!({
                    "state": "error",
                    "source": "codex:hook:Stop",
                    "detail": detail,
                    "bubble": "작업 중 오류가 발생했습니다.",
                    "transcriptPath": transcript_path,
                    "ttl": 6.0,
                    "nextState": "idle"
                })
            } else if matches!(reason_upper.as_str(), "USER_CANCELED" | "INTERRUPTED" | "ABORTED") {
                json!({
                    "state": "idle",
                    "source": "codex:hook:Stop",
                    "detail": "codex canceled",
                    "transcriptPath": transcript_path
                })
            } else {
                let mut p = json!({
                    "source": "codex:hook:Stop",
                    "transcriptPath": transcript_path,
                    "sequence": [
                        {
                            "state": "responding",
                            "duration": 2.0,
                            "minDuration": 1.4,
                            "detail": "replying",
                            "extractBubble": true
                        },
                        { "state": "done", "duration": 3.8, "detail": "done" },
                        { "state": "idle", "detail": "" }
                    ]
                });
                if !inline_reply.is_empty() {
                    p["replyText"] = json!(inline_reply);
                }
                p
            };
            (Some(payload), json!({}))
        }
        _ => (None, json!({})),
    }
}

/// Fast fail-open Antigravity hook CLI entry (`agent-companion.exe --hook`).
/// Never initializes WebView2 or GUI; completes in <5ms.
pub fn run_hook_cli() {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let event: Value = serde_json::from_str(raw.trim()).unwrap_or_else(|_| json!({}));

    let (bridge_payload, hook_response) = map_event(&event);
    if let Some(payload) = bridge_payload {
        post_to_bridge(&payload);
    }

    let out = serde_json::to_string(&hook_response).unwrap_or_else(|_| "{}".to_string());
    let _ = std::io::stdout().write_all(out.as_bytes());
    let _ = std::io::stdout().flush();
}

/// Fast fail-open Codex CLI / Desktop App hook entry (`agent-companion.exe --hook-codex`).
/// Always exits 0 with `{}` so it never blocks Codex execution or permission flows.
pub fn run_codex_hook_cli() {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let event: Value = serde_json::from_str(raw.trim()).unwrap_or_else(|_| json!({}));

    let (bridge_payload, hook_response) = map_codex_event(&event);
    if let Some(payload) = bridge_payload {
        post_to_bridge(&payload);
    }

    let out = serde_json::to_string(&hook_response).unwrap_or_else(|_| "{}".to_string());
    let _ = std::io::stdout().write_all(out.as_bytes());
    let _ = std::io::stdout().flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn post_tool_use_ignores_empty_or_falsy_error_fields() {
        for empty_err in [
            json!(null),
            json!(""),
            json!("   "),
            json!(false),
            json!(0),
            json!({}),
            json!([]),
            json!({"message": "", "code": 0}),
        ] {
            let ev = json!({
                "hookEventName": "PostToolUse",
                "toolCall": { "name": "read_file" },
                "error": empty_err
            });
            let (payload, _) = map_event(&ev);
            let p = payload.expect("expected bridge payload");
            assert_eq!(
                p["state"], "working",
                "empty/falsy error {empty_err:?} must map to working, not error"
            );
            assert_eq!(p["detail"], "read_file");
        }
    }

    #[test]
    fn post_tool_use_detects_real_errors_and_snake_case_fields() {
        let ev1 = json!({
            "hookEventName": "PostToolUse",
            "toolCall": { "name": "read_file" },
            "error": "ENOENT: file not found"
        });
        let (p1, _) = map_event(&ev1);
        assert_eq!(p1.unwrap()["state"], "error");

        let ev2 = json!({
            "hook_event_name": "PostToolUse",
            "tool_call": { "name": "edit_file" },
            "error": { "message": "Target not found" }
        });
        let (p2, _) = map_event(&ev2);
        let p2 = p2.unwrap();
        assert_eq!(p2["state"], "error");
        assert_eq!(p2["detail"], "edit_file error");
    }

    #[test]
    fn stop_ignores_empty_error_and_reports_real_error() {
        let ok_ev = json!({
            "hookEventName": "Stop",
            "terminationReason": "NO_TOOL_CALL",
            "error": ""
        });
        let (p_ok, _) = map_event(&ok_ev);
        let p_ok = p_ok.unwrap();
        assert!(p_ok.get("sequence").is_some(), "empty error must finish with sequence");

        let err_ev = json!({
            "hookEventName": "Stop",
            "terminationReason": "NO_TOOL_CALL",
            "error": { "message": "Quota exceeded" }
        });
        let (p_err, _) = map_event(&err_ev);
        let p_err = p_err.unwrap();
        assert_eq!(p_err["state"], "error");
        assert_eq!(p_err["detail"], "Quota exceeded");
    }

    #[test]
    fn post_tool_use_handles_meta_tools_and_ask_question_and_post_invocation_has_no_working_fallback() {
        let ask_ev = json!({
            "hookEventName": "PostToolUse",
            "toolCall": { "name": "ask_question" }
        });
        let (p_ask, _) = map_event(&ask_ev);
        assert_eq!(p_ask.unwrap()["state"], "thinking");

        let focus_ev = json!({
            "hookEventName": "PostToolUse",
            "toolCall": { "name": "update_focus" }
        });
        let (p_focus, _) = map_event(&focus_ev);
        assert!(p_focus.is_none());

        let post_inv = json!({ "hookEventName": "PostInvocation" });
        let (p_inv, _) = map_event(&post_inv);
        let p_inv = p_inv.unwrap();
        assert!(p_inv.get("fallbackState").is_none());
        assert_eq!(p_inv["onlyIfNewReply"], true);
    }

    #[test]
    fn codex_hook_event_mapping_covers_lifecycle_and_errors() {
        let prompt = json!({
            "hook_event_name": "UserPromptSubmit",
            "transcript_path": "/tmp/rollout.jsonl"
        });
        let (p_prompt, out_prompt) = map_codex_event(&prompt);
        let p_prompt = p_prompt.unwrap();
        assert_eq!(p_prompt["state"], "thinking");
        assert_eq!(p_prompt["source"], "codex:hook:UserPromptSubmit");
        assert_eq!(p_prompt["syncReplyCursor"], true);
        assert_eq!(out_prompt, json!({}));

        let perm = json!({
            "hook_event_name": "PermissionRequest",
            "tool_name": "exec_command"
        });
        let (p_perm, _) = map_codex_event(&perm);
        assert_eq!(p_perm.unwrap()["state"], "waiting");

        let pre_web = json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "exec",
            "tool_input": "await tools.web__run({search_query: []});"
        });
        let (p_pre, _) = map_codex_event(&pre_web);
        let p_pre = p_pre.unwrap();
        assert_eq!(p_pre["state"], "working");
        assert_eq!(p_pre["detail"], "web__run");
        assert_eq!(p_pre["bubble"], "웹 검색 중...");

        let post_err = json!({
            "hook_event_name": "PostToolUse",
            "tool_name": "exec_command",
            "tool_response": { "exit_code": 1 }
        });
        let (p_err, _) = map_codex_event(&post_err);
        assert_eq!(p_err.unwrap()["state"], "error");

        let post_ok = json!({
            "hook_event_name": "PostToolUse",
            "tool_name": "exec_command",
            "tool_response": { "exit_code": 0 }
        });
        let (p_ok, _) = map_codex_event(&post_ok);
        assert_eq!(p_ok.unwrap()["state"], "thinking");

        let stop_ok = json!({
            "hook_event_name": "Stop",
            "last_assistant_message": "작업을 완료했습니다."
        });
        let (p_stop, out_stop) = map_codex_event(&stop_ok);
        let p_stop = p_stop.unwrap();
        assert_eq!(p_stop["source"], "codex:hook:Stop");
        assert_eq!(p_stop["replyText"], "작업을 완료했습니다.");
        assert!(p_stop.get("sequence").is_some());
        assert_eq!(out_stop, json!({}));

        let interrupt = json!({ "hook_event_name": "Interrupt" });
        let (p_int, _) = map_codex_event(&interrupt);
        assert_eq!(p_int.unwrap()["state"], "idle");
    }

    #[test]
    fn codex_hook_installer_merges_and_uninstalls_cleanly() {
        let tmp = std::env::temp_dir().join(format!("codex_hook_inst_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let hooks_file = tmp.join("hooks.json");

        // Pre-existing user hook must be preserved across install & uninstall
        fs::write(
            &hooks_file,
            r#"{
  "description": "My custom hooks",
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [{ "type": "command", "command": "echo user-guard" }]
      }
    ]
  }
}
"#,
        )
        .unwrap();

        assert!(!is_codex_hook_installed_at(&hooks_file));
        install_codex_hook_at(&hooks_file, "\"C:/app/agent-companion.exe\" --hook-codex").unwrap();
        assert!(is_codex_hook_installed_at(&hooks_file));

        // Reinstalling is idempotent (no duplicate entries)
        install_codex_hook_at(&hooks_file, "\"C:/app/agent-companion.exe\" --hook-codex").unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&hooks_file).unwrap()).unwrap();
        assert_eq!(parsed["description"], "My custom hooks");
        assert_eq!(parsed["hooks"]["PreToolUse"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["hooks"]["Interrupt"][0]["hooks"][0]["timeout"], 2);
        assert_eq!(parsed["hooks"]["SessionEnd"][0]["hooks"][0]["timeout"], 2);
        assert_eq!(parsed["hooks"]["Stop"][0]["hooks"][0]["async"], true);

        uninstall_codex_hook_at(&hooks_file).unwrap();
        assert!(!is_codex_hook_installed_at(&hooks_file));
        let after: Value = serde_json::from_str(&fs::read_to_string(&hooks_file).unwrap()).unwrap();
        assert_eq!(after["hooks"]["PreToolUse"].as_array().unwrap().len(), 1);
        assert_eq!(after["hooks"]["PreToolUse"][0]["matcher"], "^Bash$");
        assert!(after["hooks"].get("Stop").is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
