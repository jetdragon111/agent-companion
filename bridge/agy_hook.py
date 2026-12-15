#!/usr/bin/env python3
"""
bridge/agy_hook.py — Fast, fail-open Antigravity lifecycle hook dispatcher.

Reads Antigravity hook JSON payload from stdin, maps lifecycle events to Mecha-Shark
widget states, pushes a non-blocking HTTP POST (<350ms timeout) to the local bridge
server, and emits a strict protojson-compatible response on stdout.

Supported events (configured via `.agents/hooks.json`):
  - SessionStart   -> idle
  - PreInvocation  -> thinking
  - PostToolUse    -> error (if tool errored, 2.5s -> working) else working
  - PostInvocation -> responding (3.5s -> idle)
  - Stop           -> error (if ERROR, 6s -> idle) | idle (if USER_CANCELED)
                      | sequence: responding (6.5s+, up to 3 stacked bubbles) -> done (5.0s) -> idle
"""

import json
import os
import sys
import urllib.error
import urllib.request

BRIDGE_URL = os.environ.get("MECHA_SHARK_BRIDGE_URL", "http://127.0.0.1:8765/api/state")
HTTP_TIMEOUT = 0.35


def post_payload(payload: dict):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        BRIDGE_URL,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT):
            pass
    except (urllib.error.URLError, TimeoutError, OSError):
        # Fail silently if widget bridge server is not currently running
        pass


TOOL_BUBBLES = {
    "read_file": "파일 확인 중...",
    "view_file": "파일 확인 중...",
    "edit_file": "파일 수정 중...",
    "write_file": "파일 작성 중...",
    "replace_file_content": "파일 수정 중...",
    "multi_replace_file_content": "파일 수정 중...",
    "run_command": "명령 실행 중...",
    "search_web": "웹 검색 중...",
    "grep_search": "코드 검색 중...",
    "find_by_name": "파일 탐색 중...",
    "list_dir": "폴더 확인 중...",
    "invoke_subagent": "서브에이전트 작업 중...",
    "update_steps": "진행 단계 업데이트 중...",
    "update_focus": "작업 진행 중...",
}


def _resolve_transcript_path(event: dict) -> str:
    for key in ("transcriptPath", "transcript_path"):
        val = event.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    conv_id = event.get("conversationId") or event.get("conversation_id") or ""
    if isinstance(conv_id, str) and conv_id.strip():
        candidate = os.path.join(
            os.path.expanduser("~"),
            ".gemini",
            "antigravity",
            "brain",
            conv_id.strip(),
            ".system_generated",
            "logs",
            "transcript.jsonl",
        )
        if os.path.isfile(candidate):
            return candidate
    return ""


def _extract_inline_reply(event: dict) -> str:
    for key in ("response", "assistantMessage", "outputText", "message", "text", "content"):
        val = event.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:1200]
        if isinstance(val, dict):
            nested = val.get("text") or val.get("content")
            if isinstance(nested, str) and nested.strip():
                return nested.strip()[:1200]
    return ""


def map_event(event: dict) -> tuple[dict | None, dict]:
    """Return (bridge_payload_or_None, hook_stdout_json)."""
    hook_name = str(event.get("hookEventName", ""))
    transcript_path = _resolve_transcript_path(event)
    inline_reply = _extract_inline_reply(event)

    if hook_name == "SessionStart":
        return (
            {"state": "idle", "source": "hook:SessionStart", "detail": "session ready"},
            {},
        )

    if hook_name == "PreInvocation":
        inv = event.get("invocationNum", 0)
        return (
            {
                "state": "thinking",
                "source": "hook:PreInvocation",
                "detail": f"turn step {inv}",
                "transcriptPath": transcript_path,
                "syncReplyCursor": inv == 0,
                "ttl": 300.0,
                "nextState": "idle",
            },
            {},
        )

    # Note: PreToolUse is intentionally NOT registered so this status widget can never
    # deny or override Antigravity's native tool permission prompts. Live pre-tool `working`
    # and mid-turn `responding` states are detected passively by bridge/server.py's watcher.

    if hook_name == "PostToolUse":
        tool_name = str(event.get("toolCall", {}).get("name", "tool"))
        err = event.get("error")
        if err:
            return (
                {
                    "state": "error",
                    "source": "hook:PostToolUse",
                    "detail": f"{tool_name} error",
                    "bubble": f"{tool_name} 오류 발생",
                    "ttl": 2.5,
                    "nextState": "working",
                },
                {},
            )
        return (
            {
                "state": "working",
                "source": "hook:PostToolUse",
                "detail": tool_name,
                "bubble": TOOL_BUBBLES.get(tool_name, f"{tool_name} 실행 중..."),
                "ttl": 180.0,
                "nextState": "idle",
            },
            {},
        )

    if hook_name == "PostInvocation":
        # Only enter `responding` if the invocation actually emitted a new visible text reply;
        # otherwise stay in `working` instead of falsely flashing `responding` between tool steps.
        payload = {
            "state": "responding",
            "source": "hook:PostInvocation",
            "detail": "responding",
            "transcriptPath": transcript_path,
            "onlyIfNewReply": True,
            "fallbackState": "working",
            "ttl": 3.5,
            "nextState": "idle",
        }
        if inline_reply:
            payload["replyText"] = inline_reply
        return payload, {}

    if hook_name == "Stop":
        reason = str(event.get("terminationReason", "NO_TOOL_CALL"))
        err = event.get("error")
        if reason == "ERROR" or err:
            payload = {
                "state": "error",
                "source": "hook:Stop",
                "detail": str(err or reason)[:80],
                "bubble": "작업 중 오류가 발생했습니다.",
                "ttl": 6.0,
                "nextState": "idle",
            }
        elif reason == "USER_CANCELED":
            payload = {
                "state": "idle",
                "source": "hook:Stop",
                "detail": "canceled",
            }
        else:
            payload = {
                "source": "hook:Stop",
                "transcriptPath": transcript_path,
                "sequence": [
                    {
                        "state": "responding",
                        "duration": 2.0,
                        "minDuration": 1.4,
                        "detail": "replying",
                        "extractBubble": True,
                    },
                    {"state": "done", "duration": 3.8, "detail": "done"},
                    {"state": "idle", "detail": ""},
                ],
            }
            if inline_reply:
                payload["replyText"] = inline_reply
        # Any decision other than "continue" allows the agent to stop cleanly
        return payload, {"decision": "stop"}

    return None, {}


def main():
    raw = sys.stdin.read().strip()
    event = {}
    if raw:
        try:
            event = json.loads(raw)
        except json.JSONDecodeError:
            event = {}

    bridge_payload, hook_response = map_event(event)
    if bridge_payload is not None:
        post_payload(bridge_payload)

    sys.stdout.write(json.dumps(hook_response, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
