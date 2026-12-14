#!/usr/bin/env python3
"""
bridge/server.py — Zero-dependency local HTTP + SSE state bridge & static viewer server
for the Antigravity Mecha-Shark Live2D (WebGL2) Widget.

Endpoints:
  GET  /viewer/...        Static project files (viewer, assets, etc.)
  GET  /api/health        Server health, client count, and current state
  GET  /api/state         Current widget state JSON snapshot
  POST /api/state         Update widget state (single state or timed sequence)
  GET  /api/events        Server-Sent Events (SSE) stream pushing live state updates

Usage:
  python -X utf8 bridge/server.py --port 8765
  python -X utf8 bridge/server.py --port 8765 --watch-logs
"""

import argparse
import glob
import json
import os
import queue
import re
import sys
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VALID_STATES = ("idle", "thinking", "working", "responding", "done", "error")


def _extract_reply_sentences(text: str, max_sentences: int = 3, max_chars: int = 96) -> list[str]:
    """
    Zero-cost local extractor: strip markdown/code blocks and pull up to `max_sentences`
    clean sentences from the very beginning of the model's reply.
    """
    if not text:
        return []
    # Drop fenced code blocks
    cleaned = re.sub(r"```[\s\S]*?```", "\n", text)
    # Replace markdown links [label](url) -> label
    cleaned = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", cleaned)
    # Drop bare URLs
    cleaned = re.sub(r"https?://\S+", "", cleaned)
    # Drop inline markdown emphasis/code markers while preserving single `_` in identifiers and `~/` paths
    cleaned = re.sub(r"(\*\*|__|~~|`|(?<!\w)\*(?!\s)|(?<!\s)\*(?!\w))", "", cleaned)

    raw_sentences: list[str] = []
    for raw_line in cleaned.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # Skip markdown horizontal rules & table separator rows
        if re.match(r"^[-=|:+\s]{3,}$", line):
            continue
        line = re.sub(r"^\s*(#{1,6}\s*|[-•*]\s*|\d+[.)]\s*|>+\s*)", "", line).strip()
        line = re.sub(r"\s+", " ", line).strip()
        if len(line) < 2:
            continue

        # Split line into sentences on Korean/English terminal punctuation
        parts = re.split(r"(?<=[.!?。！？])\s+", line)
        for part in parts:
            s = part.strip()
            if not s:
                continue
            # Merge tiny non-sentence lead-in fragments (< 12 chars without terminal punctuation)
            prev_is_leadin = (
                raw_sentences
                and len(raw_sentences[-1]) < 12
                and not re.search(r"[.!?。！？]$", raw_sentences[-1])
                and (len(raw_sentences[-1]) + 1 + len(s)) <= max_chars
            )
            if prev_is_leadin:
                raw_sentences[-1] = f"{raw_sentences[-1]} {s}"
            else:
                raw_sentences.append(s)
            if len(raw_sentences) >= max_sentences + 2:
                break
        if len(raw_sentences) >= max_sentences + 2:
            break

    result: list[str] = []
    for s in raw_sentences:
        s = re.sub(r"\s+", " ", s).strip()
        if len(s) < 3:
            continue
        if len(s) > max_chars:
            s = s[: max_chars - 1].rstrip() + "…"
        result.append(s)
        if len(result) >= max_sentences:
            break
    return result


def _clean_markdown_snippet(text: str, max_chars: int = 96) -> str:
    """Backwards-compatible single-sentence wrapper around `_extract_reply_sentences`."""
    sents = _extract_reply_sentences(text, max_sentences=1, max_chars=max_chars)
    return sents[0] if sents else ""


def _read_latest_reply_from_file(path: str, max_sentences: int = 3, max_chars: int = 96) -> tuple[str | None, list[str]]:
    """Read tail of a single `transcript.jsonl` and extract `(reply_key, sentences)`."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 524288))
            raw = f.read().decode("utf-8", errors="ignore")
    except OSError:
        return None, []

    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    for ln in reversed(lines):
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        is_model_reply = obj.get("type") == "PLANNER_RESPONSE" or (
            obj.get("source") == "MODEL" and obj.get("type") not in ("GENERIC", "TOOL_RESULT")
        )
        if not is_model_reply:
            continue
        content = obj.get("content") or obj.get("response") or obj.get("text") or ""
        if isinstance(content, str) and content.strip() and not content.lstrip().startswith("Created At:"):
            sents = _extract_reply_sentences(content, max_sentences=max_sentences, max_chars=max_chars)
            if sents:
                step_idx = obj.get("step_index", "")
                created_at = obj.get("created_at", "")
                head = sents[0][:28]
                return f"{path}#{step_idx}:{created_at}:{head}", sents
    return None, []


def extract_latest_reply_info(
    brain_root: str | None = None,
    transcript_path: str | None = None,
    max_sentences: int = 3,
    max_chars: int = 96,
    max_age_sec: float = 240.0,
) -> tuple[str | None, list[str]]:
    """
    Zero-cost local extractor: reads the tail of the target (or most recently modified)
    Antigravity `transcript.jsonl` and returns `(reply_key, sentences)` for the latest
    `PLANNER_RESPONSE` containing visible text content.
    Always falls back to scanning `brain_root` if `transcript_path` is missing or non-JSONL.
    """
    if not brain_root:
        brain_root = os.path.join(os.path.expanduser("~"), ".gemini", "antigravity", "brain")

    if transcript_path and os.path.isfile(transcript_path):
        try:
            real_tp = os.path.realpath(transcript_path)
            real_root = os.path.realpath(brain_root)
            if os.path.commonpath([real_tp, real_root]) == real_root:
                key, sents = _read_latest_reply_from_file(
                    real_tp, max_sentences=max_sentences, max_chars=max_chars
                )
                if key and sents:
                    return key, sents
        except ValueError:
            pass

    if not os.path.isdir(brain_root):
        return None, []

    now = time.time()
    pattern = os.path.join(brain_root, "*", ".system_generated", "logs", "transcript.jsonl")
    candidates: list[tuple[float, str]] = []
    for path in glob.glob(pattern):
        try:
            mt = os.path.getmtime(path)
        except OSError:
            continue
        if (now - mt) <= max_age_sec:
            candidates.append((mt, path))

    candidates.sort(key=lambda item: item[0], reverse=True)
    for _, path in candidates[:3]:
        key, sents = _read_latest_reply_from_file(
            path, max_sentences=max_sentences, max_chars=max_chars
        )
        if key and sents:
            return key, sents
    return None, []


def extract_latest_reply_snippet(
    brain_root: str | None = None,
    transcript_path: str | None = None,
    max_chars: int = 96,
    max_age_sec: float = 240.0,
) -> str:
    _, sents = extract_latest_reply_info(
        brain_root=brain_root,
        transcript_path=transcript_path,
        max_sentences=1,
        max_chars=max_chars,
        max_age_sec=max_age_sec,
    )
    return sents[0] if sents else ""


class StateHub:
    """Thread-safe state store, timed sequence scheduler, and SSE fan-out broadcaster."""

    def __init__(self):
        self._lock = threading.Lock()
        self._clients: set[queue.Queue] = set()
        self._seq = 0
        self._timer_gen = 0
        self._started_at = time.time()
        self._work_sec = 0.0
        self._work_last_ts = self._started_at
        init_key, _ = extract_latest_reply_info()
        self._last_reply_key: str | None = init_key
        self._turn_start_reply_key: str | None = init_key
        self._current = {
            "state": "idle",
            "source": "init",
            "detail": "",
            "bubble": "",
            "bubbles": [],
            "camera": None,
            "workSec": 0.0,
            "seq": 0,
            "updatedAt": time.time(),
        }

    def _advance_work_clock_locked(self, now: float, next_state: str | None = None):
        elapsed = max(0.0, now - self._work_last_ts)
        self._work_last_ts = now
        prev_state = self._current.get("state", "idle")
        if prev_state in ("thinking", "working"):
            self._work_sec += elapsed
        elif prev_state == "idle":
            self._work_sec = max(0.0, self._work_sec - elapsed * 0.35)
        if next_state == "done" and prev_state != "done":
            self._work_sec = max(0.0, self._work_sec - 45.0)

    def snapshot(self) -> dict:
        with self._lock:
            self._advance_work_clock_locked(time.time())
            snap = dict(self._current)
            snap["workSec"] = round(self._work_sec, 1)
            return snap

    def client_count(self) -> int:
        with self._lock:
            return len(self._clients)

    def uptime(self) -> float:
        return round(time.time() - self._started_at, 1)

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=32)
        with self._lock:
            self._clients.add(q)
            initial = dict(self._current)
        q.put_nowait(initial)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            self._clients.discard(q)

    def _apply_and_broadcast(
        self,
        state: str,
        source: str,
        detail: str,
        camera: str | None,
        bubble: str = "",
        bubbles: list[str] | None = None,
    ):
        clean_bubbles = [str(b).strip()[:140] for b in (bubbles or []) if str(b).strip()][:3]
        clean_bubble = str(bubble or "").strip()[:140]
        if not clean_bubbles and clean_bubble:
            clean_bubbles = [clean_bubble]
        if clean_bubbles and not clean_bubble:
            clean_bubble = clean_bubbles[0]

        with self._lock:
            now = time.time()
            self._advance_work_clock_locked(now, next_state=state)
            self._seq += 1
            self._current = {
                "state": state,
                "source": source,
                "detail": detail,
                "bubble": clean_bubble,
                "bubbles": clean_bubbles,
                "camera": camera,
                "workSec": round(self._work_sec, 1),
                "seq": self._seq,
                "updatedAt": now,
            }
            payload = dict(self._current)
            dead = []
            for q in self._clients:
                try:
                    q.put_nowait(payload)
                except queue.Full:
                    try:
                        q.get_nowait()
                        q.put_nowait(payload)
                    except Exception:
                        dead.append(q)
            for q in dead:
                self._clients.discard(q)
        return payload

    def set_state(
        self,
        state: str,
        source: str = "api",
        detail: str = "",
        camera: str | None = None,
        ttl: float | None = None,
        next_state: str = "idle",
        bubble: str = "",
        bubbles: list[str] | None = None,
    ) -> dict:
        if state not in VALID_STATES:
            raise ValueError(f"Invalid state '{state}'. Valid: {', '.join(VALID_STATES)}")
        if next_state not in VALID_STATES:
            next_state = "idle"

        with self._lock:
            self._timer_gen += 1
            gen = self._timer_gen

        payload = self._apply_and_broadcast(
            state, source, detail, camera, bubble=bubble, bubbles=bubbles
        )

        if ttl is not None and ttl > 0:
            def _decay():
                with self._lock:
                    if self._timer_gen != gen:
                        return
                self._apply_and_broadcast(next_state, "auto-decay", "", None, bubble="", bubbles=[])

            t = threading.Timer(float(ttl), _decay)
            t.daemon = True
            t.start()

        return payload

    def sync_turn_cursor(self, transcript_path: str | None = None):
        """Record the last reply key at turn start so we recognize brand-new replies cleanly."""
        key, _ = extract_latest_reply_info(transcript_path=transcript_path)
        if key:
            with self._lock:
                self._last_reply_key = key
                self._turn_start_reply_key = key

    def consume_new_reply(self, transcript_path: str | None = None) -> list[str]:
        """Return latest model reply sentences (up to 3) ONLY if not announced yet."""
        key, sents = extract_latest_reply_info(transcript_path=transcript_path)
        if not key or not sents:
            return []
        with self._lock:
            if key == self._last_reply_key:
                return []
            self._last_reply_key = key
        return sents

    def mark_reply_announced(
        self, transcript_path: str | None = None, require_new_this_turn: bool = False
    ) -> list[str]:
        """
        Extract latest reply sentences (up to 3) and record its key.
        If `require_new_this_turn` is True, returns [] when the transcript still only holds
        the pre-turn reply (so callers know to retry briefly for transcript flush).
        """
        key, sents = extract_latest_reply_info(transcript_path=transcript_path)
        if not key or not sents:
            return []
        with self._lock:
            if require_new_this_turn and self._turn_start_reply_key and key == self._turn_start_reply_key:
                return []
            self._last_reply_key = key
        return sents

    def enrich_active_responding(self, bubbles: list[str]) -> bool:
        """
        If the widget is currently in `responding` without bubbles (e.g. Stop fired before
        transcript.jsonl flushed), push the extracted sentences WITHOUT cancelling the
        active `responding -> done -> idle` sequence timer.
        """
        clean = [str(b).strip()[:140] for b in (bubbles or []) if str(b).strip()][:3]
        if not clean:
            return False
        with self._lock:
            if self._current.get("state") != "responding":
                return False
            if self._current.get("bubbles"):
                return False
            src = self._current.get("source", "watcher")
            detail = self._current.get("detail", "replying")
            camera = self._current.get("camera")
        self._apply_and_broadcast("responding", src, detail, camera, bubble=clean[0], bubbles=clean)
        return True

    def set_sequence(
        self, steps: list[dict], source: str = "api", detail: str = "", transcript_path: str | None = None
    ) -> dict:
        """
        Play a timed sequence of states asynchronously without blocking callers.
        Supports up to 3 stacked reply sentences and background retry if `transcript.jsonl`
        flushes slightly after `Stop` fires.
        """
        if not steps:
            raise ValueError("Sequence must contain at least one step")
        for st in steps:
            if st.get("state") not in VALID_STATES:
                raise ValueError(f"Invalid state in sequence: {st.get('state')}")

        with self._lock:
            self._timer_gen += 1
            gen = self._timer_gen

        def _resolve_bubbles(step_dict: dict, require_fresh: bool = False) -> list[str]:
            raw_list = step_dict.get("bubbles")
            if isinstance(raw_list, list) and raw_list:
                return [str(x).strip()[:140] for x in raw_list if str(x).strip()][:3]
            b = str(step_dict.get("bubble", "")).strip()[:140]
            if b:
                return [b]
            if step_dict.get("extractBubble"):
                return self.mark_reply_announced(
                    transcript_path=transcript_path,
                    require_new_this_turn=require_fresh,
                )
            return []

        first = steps[0]
        first_need_extract = bool(first.get("extractBubble")) and not first.get("bubble") and not first.get("bubbles")
        first_bubbles = _resolve_bubbles(first, require_fresh=True) if first_need_extract else _resolve_bubbles(first)
        first_payload = self._apply_and_broadcast(
            first["state"],
            source,
            first.get("detail", detail),
            first.get("camera"),
            bubble=first_bubbles[0] if first_bubbles else "",
            bubbles=first_bubbles,
        )

        if len(steps) > 1 or (first_need_extract and not first_bubbles):
            def _runner():
                nonlocal first_bubbles
                for idx, step in enumerate(steps):
                    dur = float(step.get("duration", 0))
                    step_bubbles = first_bubbles if idx == 0 else _resolve_bubbles(step)
                    if idx > 0:
                        with self._lock:
                            if self._timer_gen != gen:
                                return
                        self._apply_and_broadcast(
                            step["state"],
                            source,
                            step.get("detail", ""),
                            step.get("camera"),
                            bubble=step_bubbles[0] if step_bubbles else "",
                            bubbles=step_bubbles,
                        )

                    # Stretch responding duration naturally when 2-3 bubbles stack so user can read them
                    if step["state"] == "responding" and dur > 0:
                        min_dur = float(step.get("minDuration", dur))
                        if len(step_bubbles) >= 2:
                            dur = max(dur, min_dur + 1.3 * (len(step_bubbles) - 1))
                        else:
                            dur = max(dur, min_dur)

                    if idx < len(steps) - 1 and dur > 0:
                        start_t = time.time()
                        end = start_t + dur
                        retry_deadline = start_t + 2.6
                        next_retry = start_t + 0.16
                        waiting_for_bubble = idx == 0 and first_need_extract and not first_bubbles
                        while time.time() < end:
                            with self._lock:
                                if self._timer_gen != gen:
                                    return
                            now_t = time.time()
                            if waiting_for_bubble and now_t >= next_retry:
                                next_retry = now_t + 0.18
                                fresh = self.mark_reply_announced(
                                    transcript_path=transcript_path,
                                    require_new_this_turn=(now_t < retry_deadline - 0.35),
                                )
                                if fresh:
                                    first_bubbles = fresh
                                    waiting_for_bubble = False
                                    self.enrich_active_responding(fresh)
                                    # Extend end time if multiple sentences appeared late
                                    if len(fresh) >= 2:
                                        end = max(end, now_t + 5.2 + 1.2 * (len(fresh) - 1))
                                elif now_t >= retry_deadline:
                                    waiting_for_bubble = False
                            time.sleep(min(0.1, max(0.0, end - time.time())))

            t = threading.Thread(target=_runner, daemon=True)
            t.start()

        return first_payload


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

META_TOOLS = {"update_focus", "update_steps"}


class TranscriptWatcher(threading.Thread):
    """
    Lightweight always-on passive watcher for Antigravity local `transcript.jsonl` files.
    Detects brand-new `PLANNER_RESPONSE` steps (keyed by `step_index`) so the widget
    transitions immediately to `working` when tools begin executing — and briefly plays
    `responding` with a summary bubble when the model emits a mid-turn explanation —
    without ever registering a `PreToolUse` hook that could block or alter permissions.
    """

    def __init__(self, hub: StateHub, brain_root: str | None = None, poll_interval: float = 0.35):
        super().__init__(daemon=True)
        self.hub = hub
        self.poll_interval = poll_interval
        self._stop = threading.Event()
        if brain_root:
            self.brain_root = brain_root
        else:
            home = os.path.expanduser("~")
            self.brain_root = os.path.join(home, ".gemini", "antigravity", "brain")
        self._mtimes: dict[str, float] = {}
        self._seen_keys: dict[str, str] = {}
        self._initial_seeded = False

    def stop(self):
        self._stop.set()

    @staticmethod
    def _pick_tool_name(tool_calls: list) -> str:
        names = []
        for tc in tool_calls:
            if isinstance(tc, dict) and tc.get("name"):
                names.append(str(tc["name"]))
        for n in names:
            if n not in META_TOOLS:
                return n
        return names[0] if names else "tool"

    @staticmethod
    def _step_signature(obj: dict) -> str:
        step_idx = obj.get("step_index", "")
        created_at = obj.get("created_at", "")
        raw_content = str(obj.get("content") or obj.get("response") or "")[:40]
        tcs = obj.get("tool_calls") or []
        tc_count = len(tcs) if isinstance(tcs, list) else 0
        return f"{step_idx}|{created_at}|{tc_count}|{raw_content}"

    def _read_latest_planner_step(self, path: str) -> dict | None:
        try:
            with open(path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - 262144))
                raw = f.read().decode("utf-8", errors="ignore")
        except OSError:
            return None

        for ln in reversed(raw.splitlines()):
            ln = ln.strip()
            if not ln:
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict) and obj.get("type") == "PLANNER_RESPONSE":
                return obj
        return None

    def _scan_transcripts(self):
        pattern = os.path.join(self.brain_root, "*", ".system_generated", "logs", "transcript.jsonl")
        for path in glob.glob(pattern):
            try:
                mt = os.path.getmtime(path)
            except OSError:
                continue
            prev = self._mtimes.get(path)
            if prev is None and not self._initial_seeded:
                # Seed baseline on initial server startup so old turns are not replayed
                self._mtimes[path] = mt
                latest = self._read_latest_planner_step(path)
                if latest is not None:
                    self._seen_keys[path] = self._step_signature(latest)
                continue

            if prev is not None and mt <= prev + 0.005:
                continue
            self._mtimes[path] = mt

            latest = self._read_latest_planner_step(path)
            if latest is None:
                continue
            sig = self._step_signature(latest)
            if sig == self._seen_keys.get(path):
                continue
            self._seen_keys[path] = sig

            tool_calls = latest.get("tool_calls")
            has_tools = isinstance(tool_calls, list) and len(tool_calls) > 0
            raw_content = latest.get("content") or latest.get("response") or ""
            sentences: list[str] = []
            if isinstance(raw_content, str) and raw_content.strip() and not raw_content.lstrip().startswith("Created At:"):
                sentences = _extract_reply_sentences(raw_content, max_sentences=3, max_chars=96)

            if has_tools:
                tool_name = self._pick_tool_name(tool_calls)
                tool_bubble = TOOL_BUBBLES.get(tool_name, f"{tool_name} 실행 중...")
                if sentences:
                    # Mid-turn explanation + tool call: play `responding` long enough to read, then `working`!
                    self.hub.mark_reply_announced(transcript_path=path)
                    mid_dur = max(3.8, 2.4 + 1.3 * len(sentences))
                    self.hub.set_sequence(
                        [
                            {
                                "state": "responding",
                                "duration": mid_dur,
                                "minDuration": 3.8,
                                "detail": "summary",
                                "bubbles": sentences,
                            },
                            {
                                "state": "working",
                                "detail": tool_name,
                                "bubble": tool_bubble,
                            },
                        ],
                        source="watcher",
                        detail=tool_name,
                        transcript_path=path,
                    )
                else:
                    self.hub.set_state(
                        "working",
                        source="watcher",
                        detail=tool_name,
                        bubble=tool_bubble,
                        ttl=300.0,
                        next_state="idle",
                    )
            elif sentences:
                # Pure text reply (no tool calls): enrich Stop's active responding if already running,
                # otherwise enter `responding` directly with extracted sentences.
                self.hub.mark_reply_announced(transcript_path=path)
                if not self.hub.enrich_active_responding(sentences):
                    self.hub.set_state(
                        "responding",
                        source="watcher",
                        detail="replying",
                        bubbles=sentences,
                        ttl=14.0,
                        next_state="idle",
                    )
        self._initial_seeded = True

    def run(self):
        while not self._stop.is_set():
            try:
                if os.path.isdir(self.brain_root):
                    self._scan_transcripts()
            except Exception:
                pass
            self._stop.wait(self.poll_interval)


VALID_SKIN_LAYERS = {
    "tail_back", "legs_base", "torso_base", "arm_left", "arm_right", "neck_collar",
    "dorsal_fin", "mouth_inner", "jaw_lower", "eye_sclera_l", "eye_sclera_r",
    "eye_iris_l", "eye_iris_r", "eyelid_l", "eyelid_r", "head_base", "brow_l", "brow_r",
}


def _skin_roots() -> list[str]:
    roots = [os.path.join(ROOT_DIR, "skins")]
    appdata = os.environ.get("APPDATA")
    if appdata:
        roots.append(os.path.join(appdata, "MechaSharkCompanion", "skins"))
    else:
        roots.append(os.path.join(os.path.expanduser("~"), ".mecha-shark-companion", "skins"))
    return roots


def _is_safe_skin_id(s: str) -> bool:
    return bool(s) and len(s) <= 64 and all(c.isalnum() or c in "_-" for c in s) and s != "standard"


def _read_active_skin() -> str | None:
    appdata = os.environ.get("APPDATA")
    base = (
        os.path.join(appdata, "MechaSharkCompanion", "skins")
        if appdata
        else os.path.join(os.path.expanduser("~"), ".mecha-shark-companion", "skins")
    )
    marker = os.path.join(base, ".active")
    try:
        val = open(marker, "r", encoding="utf-8").read().strip().lower()
        return val if _is_safe_skin_id(val) else None
    except OSError:
        return None


def discover_external_skins() -> list[dict]:
    found: dict[str, dict] = {}
    for root in _skin_roots():
        if not os.path.isdir(root):
            continue
        for name in sorted(os.listdir(root)):
            full = os.path.join(root, name)
            if os.path.isdir(full):
                sid = name.lower()
                if not _is_safe_skin_id(sid) or sid in found:
                    continue
                layers: dict[str, str] = {}
                for fn in os.listdir(full):
                    if not fn.lower().endswith(".png"):
                        continue
                    stem = fn[:-4]
                    if stem in VALID_SKIN_LAYERS:
                        p = os.path.join(full, fn)
                        ver = int(os.path.getmtime(p)) if os.path.isfile(p) else 0
                        layers[stem] = f"/api/skins/{sid}/{stem}.png?v={ver}"
                if not layers:
                    continue
                label = sid
                meta = os.path.join(full, "skin.json")
                if os.path.isfile(meta):
                    try:
                        obj = json.load(open(meta, "r", encoding="utf-8"))
                        if isinstance(obj.get("label"), str) and obj["label"].strip():
                            label = obj["label"].strip()
                    except Exception:
                        pass
                found[sid] = {"id": sid, "label": label, "layers": layers}
            elif os.path.isfile(full) and name.lower().endswith(".png"):
                stem = name[:-4]
                sid = stem.lower()
                if not _is_safe_skin_id(sid) or sid in found:
                    continue
                ver = int(os.path.getmtime(full))
                found[sid] = {
                    "id": sid,
                    "label": stem,
                    "layers": {"torso_base": f"/api/skins/{sid}/torso_base.png?v={ver}"},
                }
    return list(found.values())


def resolve_external_skin_png(skin_id: str, filename: str) -> str | None:
    sid = skin_id.lower()
    if not _is_safe_skin_id(sid) or not filename.endswith(".png"):
        return None
    stem = filename[:-4]
    if stem not in VALID_SKIN_LAYERS:
        return None
    for root in _skin_roots():
        cand = os.path.join(root, sid, f"{stem}.png")
        if os.path.isfile(cand):
            return cand
        if stem == "torso_base":
            single = os.path.join(root, f"{sid}.png")
            if os.path.isfile(single):
                return single
    return None


def make_handler(hub: StateHub, directory: str):
    class BridgeHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=directory, **kwargs)

        def log_message(self, format, *args):
            # Keep terminal quiet for routine asset requests; log API traffic cleanly
            if args and isinstance(args[0], str) and "/api/" in args[0]:
                sys.stderr.write(f"[bridge] {args[0]}\n")

        def _allowed_origin(self) -> str | None:
            origin = (self.headers.get("Origin") or "").strip()
            if not origin:
                return None
            if (
                origin in ("http://127.0.0.1", "http://localhost", "http://tauri.localhost", "tauri://localhost")
                or origin.startswith("http://127.0.0.1:")
                or origin.startswith("http://localhost:")
            ):
                return origin
            return None

        def _reject_foreign_origin(self) -> bool:
            if self.headers.get("Origin") and self._allowed_origin() is None:
                self._send_json({"error": "Origin not allowed"}, HTTPStatus.FORBIDDEN)
                return True
            return False

        def _send_json(self, data: dict, status: int = HTTPStatus.OK):
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            origin = self._allowed_origin()
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            if self._reject_foreign_origin():
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            origin = self._allowed_origin()
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self):
            if self._reject_foreign_origin():
                return
            parsed = urlparse(self.path)
            if parsed.path == "/":
                self.send_response(HTTPStatus.FOUND)
                self.send_header("Location", "/viewer/")
                self.end_headers()
                return
            if parsed.path == "/api/health":
                snap = hub.snapshot()
                self._send_json(
                    {
                        "ok": True,
                        "state": snap["state"],
                        "workSec": snap.get("workSec", 0.0),
                        "clients": hub.client_count(),
                        "uptime": hub.uptime(),
                    }
                )
                return
            if parsed.path == "/api/state":
                self._send_json(hub.snapshot())
                return
            if parsed.path == "/api/events":
                self._handle_sse()
                return
            if parsed.path == "/api/skins":
                self._send_json(
                    {
                        "ok": True,
                        "skins": discover_external_skins(),
                        "active": _read_active_skin(),
                    }
                )
                return
            if parsed.path.startswith("/api/skins/"):
                rest = parsed.path[len("/api/skins/"):]
                if "/" in rest:
                    sid, fn = rest.split("/", 1)
                    png_path = resolve_external_skin_png(sid, fn)
                    if png_path:
                        with open(png_path, "rb") as f:
                            data = f.read()
                        self.send_response(HTTPStatus.OK)
                        self.send_header("Content-Type", "image/png")
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Cache-Control", "no-store")
                        origin = self._allowed_origin()
                        if origin:
                            self.send_header("Access-Control-Allow-Origin", origin)
                            self.send_header("Vary", "Origin")
                        self.end_headers()
                        self.wfile.write(data)
                        return
                self._send_json({"error": "Skin file not found"}, HTTPStatus.NOT_FOUND)
                return
            super().do_GET()

        def do_POST(self):
            if self._reject_foreign_origin():
                return
            parsed = urlparse(self.path)
            if parsed.path == "/api/skins/reload":
                self._send_json(
                    {
                        "ok": True,
                        "skins": discover_external_skins(),
                        "active": _read_active_skin(),
                    }
                )
                return
            if parsed.path != "/api/state":
                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                return

            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 65536:
                self._send_json({"error": "Invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            try:
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw)
            except Exception as exc:
                self._send_json({"error": f"Invalid JSON: {exc}"}, HTTPStatus.BAD_REQUEST)
                return

            source = str(body.get("source", "api"))[:48]
            detail = str(body.get("detail", ""))[:120]
            bubble = str(body.get("bubble", "")).strip()[:140]
            raw_bubbles = body.get("bubbles")
            bubbles: list[str] = (
                [str(x).strip()[:140] for x in raw_bubbles if str(x).strip()][:3]
                if isinstance(raw_bubbles, list)
                else []
            )
            raw_reply_text = str(body.get("replyText", "") or "").strip()
            if not bubbles and raw_reply_text:
                bubbles = _extract_reply_sentences(raw_reply_text, max_sentences=3, max_chars=96)
            transcript_path = str(body.get("transcriptPath", "") or "") or None
            if body.get("syncReplyCursor"):
                hub.sync_turn_cursor(transcript_path=transcript_path)
            if not bubbles and not bubble and body.get("extractBubble"):
                bubbles = hub.mark_reply_announced(transcript_path=transcript_path)
            if bubbles and not bubble:
                bubble = bubbles[0]

            try:
                if "sequence" in body and isinstance(body["sequence"], list):
                    steps = body["sequence"]
                    if bubbles and steps and not steps[0].get("bubbles") and not steps[0].get("bubble"):
                        steps[0]["bubbles"] = bubbles
                    payload = hub.set_sequence(
                        steps,
                        source=source,
                        detail=detail,
                        transcript_path=transcript_path,
                    )
                else:
                    state = str(body.get("state", "")).strip().lower()
                    camera = body.get("camera")
                    ttl = body.get("ttl")
                    next_state = str(body.get("nextState", "idle")).strip().lower()

                    # Mid-turn report before tool execution: show `responding` with up to 3 sentences,
                    # then continue straight into `working`.
                    if body.get("checkMidTurnReply") and state == "working":
                        mid_sents = hub.consume_new_reply(transcript_path=transcript_path)
                        if mid_sents:
                            payload = hub.set_sequence(
                                [
                                    {
                                        "state": "responding",
                                        "duration": max(3.8, 2.4 + 1.3 * len(mid_sents)),
                                        "minDuration": 3.8,
                                        "detail": "summary",
                                        "bubbles": mid_sents,
                                    },
                                    {
                                        "state": "working",
                                        "detail": detail,
                                        "bubble": bubble,
                                    },
                                ],
                                source=source,
                                detail=detail,
                                transcript_path=transcript_path,
                            )
                            self._send_json({"ok": True, **payload})
                            return

                    # PostInvocation guard: only enter `responding` if a fresh model reply exists.
                    if body.get("onlyIfNewReply"):
                        new_sents = bubbles or hub.consume_new_reply(transcript_path=transcript_path)
                        if new_sents:
                            bubbles = new_sents
                            bubble = new_sents[0]
                        else:
                            fb = str(body.get("fallbackState", "working")).strip().lower()
                            state = fb if fb in VALID_STATES else "working"

                    payload = hub.set_state(
                        state,
                        source=source,
                        detail=detail,
                        camera=camera,
                        ttl=float(ttl) if ttl is not None else None,
                        next_state=next_state,
                        bubble=bubble,
                        bubbles=bubbles,
                    )
                self._send_json({"ok": True, **payload})
            except ValueError as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)

        def _handle_sse(self):
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            origin = self._allowed_origin()
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.end_headers()

            q = hub.subscribe()
            try:
                while True:
                    try:
                        payload = q.get(timeout=15.0)
                        msg = f"event: state\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                        self.wfile.write(msg.encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        # Heartbeat keeps connection alive across proxies/browsers
                        self.wfile.write(b": ping\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                hub.unsubscribe(q)

    return BridgeHandler


def main():
    parser = argparse.ArgumentParser(description="Mecha-Shark Antigravity Bridge & Viewer Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Port (default: 8765)")
    parser.add_argument(
        "--watch-logs",
        action="store_true",
        help="(Default: enabled) Passively watch ~/.gemini/antigravity/brain transcript.jsonl files",
    )
    parser.add_argument(
        "--no-watch-logs",
        action="store_true",
        help="Disable passive transcript.jsonl watching",
    )
    args = parser.parse_args()

    hub = StateHub()
    watcher = None
    if not args.no_watch_logs:
        watcher = TranscriptWatcher(hub)
        watcher.start()
        print(f"[bridge] Passive transcript watcher enabled ({watcher.brain_root})")

    handler = make_handler(hub, ROOT_DIR)
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((args.host, args.port), handler)

    print(f"[bridge] Mecha-Shark Bridge Server listening at http://{args.host}:{args.port}/viewer/")
    print(f"[bridge] State API: POST http://{args.host}:{args.port}/api/state | SSE: /api/events")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[bridge] Shutting down...")
    finally:
        if watcher:
            watcher.stop()
        server.server_close()


if __name__ == "__main__":
    main()
