use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

const HOOK_KEY: &str = "agent-companion-status";
const LEGACY_HOOK_KEY: &str = "mecha-shark-status";

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn global_hooks_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".gemini").join("config").join("hooks.json"))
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
        .map(|m| m.contains_key(HOOK_KEY) || m.contains_key(LEGACY_HOOK_KEY))
        .unwrap_or(false)
}

pub fn install_global_hook() -> Result<String, String> {
    let path = global_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    let exe = std::env::current_exe().map_err(|e| format!("Failed to locate executable: {e}"))?;
    let exe_str = exe.to_string_lossy().replace('\\', "/");
    let cmd = format!("\"{}\" --hook", exe_str);

    let mut root = if path.exists() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("Failed to read hooks.json: {e}"))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            serde_json::Map::new()
        } else {
            serde_json::from_str::<Value>(trimmed)
                .map_err(|e| format!("Invalid JSON in hooks.json: {e}"))?
                .as_object()
                .cloned()
                .unwrap_or_default()
        }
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
    fs::write(&path, rendered).map_err(|e| format!("Failed to write hooks.json: {e}"))?;

    Ok(format!("Antigravity 전역 훅 설치 완료 (~/.gemini/config/hooks.json)"))
}

pub fn uninstall_global_hook() -> Result<String, String> {
    let path = global_hooks_path().ok_or_else(|| "Could not locate user home directory".to_string())?;
    if !path.exists() {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Failed to read hooks.json: {e}"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }
    let mut root = serde_json::from_str::<Value>(trimmed)
        .map_err(|e| format!("Invalid JSON in hooks.json: {e}"))?
        .as_object()
        .cloned()
        .unwrap_or_default();

    let removed_new = root.remove(HOOK_KEY).is_some();
    let removed_old = root.remove(LEGACY_HOOK_KEY).is_some();
    if !removed_new && !removed_old {
        return Ok("설치된 전역 훅이 없습니다.".to_string());
    }

    let mut bak = path.as_os_str().to_os_string();
    bak.push(".bak");
    let _ = fs::copy(&path, bak);

    let rendered = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed to serialize hooks.json: {e}"))?
        + "\n";
    fs::write(&path, rendered).map_err(|e| format!("Failed to write hooks.json: {e}"))?;

    Ok("Antigravity 전역 훅을 제거했습니다.".to_string())
}

pub fn tool_bubble(tool_name: &str) -> String {
    match tool_name {
        "read_file" | "view_file" => "파일 확인 중...".to_string(),
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
            "파일 수정 중...".to_string()
        }
        "write_file" => "파일 작성 중...".to_string(),
        "run_command" => "명령 실행 중...".to_string(),
        "search_web" => "웹 검색 중...".to_string(),
        "grep_search" => "코드 검색 중...".to_string(),
        "find_by_name" => "파일 탐색 중...".to_string(),
        "list_dir" => "폴더 확인 중...".to_string(),
        "invoke_subagent" => "서브에이전트 작업 중...".to_string(),
        "update_steps" => "진행 단계 업데이트 중...".to_string(),
        "update_focus" => "작업 진행 중...".to_string(),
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
    if !conv_id.is_empty() {
        if let Some(home) = home_dir() {
            let cand = home
                .join(".gemini")
                .join("antigravity")
                .join("brain")
                .join(conv_id)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            if cand.is_file() {
                return cand.to_string_lossy().to_string();
            }
        }
    }
    String::new()
}

fn extract_inline_reply(event: &Value) -> String {
    for key in ["response", "assistantMessage", "outputText", "message", "text", "content"] {
        if let Some(val) = event.get(key) {
            if let Some(s) = val.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return t.chars().take(1200).collect();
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
                "detail": "session ready"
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

fn post_to_bridge(payload: &Value) {
    let body = match serde_json::to_vec(payload) {
        Ok(b) => b,
        Err(_) => return,
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], 8765));
    let timeout = Duration::from_millis(350);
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
}
