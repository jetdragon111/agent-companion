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
import base64
import glob
import json
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ALLOWED_STATIC_ROOTS = (
    os.path.realpath(os.path.join(ROOT_DIR, "viewer")),
    os.path.realpath(os.path.join(ROOT_DIR, "assets")),
)
_RE_FENCED_CODE = re.compile(r"```[\s\S]*?```")
_RE_BARE_URL = re.compile(r"https?://\S+")
_RE_INLINE_MD = re.compile(r"(\*\*|__|~~|`|(?<!\w)\*(?!\s)|(?<!\s)\*(?!\w))")
_RE_HRULE = re.compile(r"^[-=|:+\s]{3,}$")
_RE_LIST_PREFIX = re.compile(r"^\s*(#{1,6}\s*|[-•*]\s*|\d+[.)]\s*|>+\s*)")
_RE_WHITESPACE = re.compile(r"\s+")
_RE_SENT_SPLIT = re.compile(r"(?<=[.!?。！？])\s+")
_RE_TERM_PUNCT = re.compile(r"[.!?。！？]$")
VALID_STATES = ("idle", "drowsy", "sleeping", "thinking", "working", "waiting", "responding", "done", "error")
MAX_TTL_SEC = 86400.0


def _sanitize_duration(val) -> float:
    try:
        f = float(val)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(f) or f <= 0.0:
        return 0.0
    return min(f, MAX_TTL_SEC)


def _strip_markdown_links(text: str) -> str:
    """Replace markdown links `[label](url)` with `label` in strict O(n) time."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        lb = text.find("[", i)
        if lb < 0:
            out.append(text[i:])
            break
        rb = text.find("]", lb + 1)
        if rb < 0:
            out.append(text[i:])
            break
        next_lb = text.find("[", lb + 1, rb)
        if next_lb >= 0:
            out.append(text[i:next_lb])
            i = next_lb
            continue
        if rb + 1 < n and text[rb + 1] == "(":
            rp = text.find(")", rb + 2)
            if rp < 0:
                out.append(text[i:])
                break
            if rp > rb + 2 and rb > lb + 1:
                out.append(text[i:lb])
                out.append(text[lb + 1:rb])
                i = rp + 1
                continue
        out.append(text[i:rb + 1])
        i = rb + 1
    return "".join(out)


def _extract_reply_sentences(text: str, max_sentences: int = 3, max_chars: int = 96) -> list[str]:
    """
    Zero-cost local extractor: strip markdown/code blocks and pull up to `max_sentences`
    clean sentences from the very beginning of the model's reply.
    """
    if not text:
        return []
    # Drop fenced code blocks
    cleaned = _RE_FENCED_CODE.sub("\n", text)
    # Replace markdown links [label](url) -> label (linear time, avoids ReDoS)
    cleaned = _strip_markdown_links(cleaned)
    # Drop bare URLs
    cleaned = _RE_BARE_URL.sub("", cleaned)
    # Drop inline markdown emphasis/code markers while preserving single `_` in identifiers and `~/` paths
    cleaned = _RE_INLINE_MD.sub("", cleaned)

    raw_sentences: list[str] = []
    for raw_line in cleaned.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # Skip markdown horizontal rules & table separator rows
        if _RE_HRULE.match(line):
            continue
        line = _RE_LIST_PREFIX.sub("", line).strip()
        line = _RE_WHITESPACE.sub(" ", line).strip()
        if len(line) < 2:
            continue

        # Split line into sentences on Korean/English terminal punctuation
        parts = _RE_SENT_SPLIT.split(line)
        for part in parts:
            s = part.strip()
            if not s:
                continue
            # Merge tiny non-sentence lead-in fragments (< 12 chars without terminal punctuation)
            prev_is_leadin = (
                raw_sentences
                and len(raw_sentences[-1]) < 12
                and not _RE_TERM_PUNCT.search(raw_sentences[-1])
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
        s = _RE_WHITESPACE.sub(" ", s).strip()
        if len(s) < 3:
            continue
        if len(s) > max_chars:
            s = s[: max_chars - 1].rstrip() + "…"
        result.append(s)
        if len(result) >= max_sentences:
            break
    return result


def _norm_reply_path(path: str) -> str:
    p = os.path.normpath(path)
    if p.startswith("\\\\?\\"):
        p = p[4:]
    return os.path.normcase(p)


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

    norm_path = _norm_reply_path(path)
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
                return f"{norm_path}#{step_idx}:{created_at}:{head}", sents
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

    if transcript_path:
        try:
            real_tp = os.path.realpath(transcript_path)
            real_root = os.path.realpath(brain_root)
            if (
                os.path.commonpath([real_tp, real_root]) == real_root
                and real_tp != real_root
                and os.path.isfile(real_tp)
            ):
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


class StateHub:
    """Thread-safe state store, timed sequence scheduler, and SSE fan-out broadcaster."""

    def __init__(self):
        self._lock = threading.Lock()
        self._clients: set[queue.Queue] = set()
        self._seq = 0
        self._timer_gen = 0
        self._started_at = time.time()
        self._work_sec = 0.0
        self._idle_sec = 0.0
        self._work_last_ts = self._started_at
        init_key, _ = extract_latest_reply_info()
        self._last_reply_key: str | None = init_key
        self._turn_start_reply_key: str | None = init_key
        self._turn_active = False
        self._turn_started_at = 0.0
        self._turn_epoch = 0
        self._baseline_epoch = 0
        self._uia_stream_active = False
        self._uia_stream_started_at = 0.0
        self._uia_stream_bubbles: list[str] = []
        self._announced_heads: list[tuple[float, str]] = []
        self._active_timer: threading.Timer | None = None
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
            self._idle_sec = 0.0
            self._work_sec += elapsed
        elif prev_state in ("idle", "drowsy", "sleeping"):
            self._idle_sec += elapsed
            if self._idle_sec >= 300.0 or prev_state in ("drowsy", "sleeping"):
                self._work_sec = 0.0
            else:
                self._work_sec = max(0.0, self._work_sec - elapsed * 2.0)
        else:
            self._idle_sec = 0.0
        if next_state == "done" and prev_state != "done":
            self._work_sec = max(0.0, self._work_sec - 45.0)
        elif next_state in ("drowsy", "sleeping"):
            self._idle_sec = max(self._idle_sec, 300.0)
            self._work_sec = 0.0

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
            initial = dict(self._current)
            q.put_nowait(initial)
            self._clients.add(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            self._clients.discard(q)

    def _cancel_timer_locked(self):
        t = self._active_timer
        self._active_timer = None
        if t is not None:
            t.cancel()

    def _arm_timer_locked(self, delay_sec: float, fn):
        self._cancel_timer_locked()
        t = threading.Timer(delay_sec, fn)
        t.daemon = True
        self._active_timer = t
        t.start()

    def _apply_and_broadcast_locked(
        self,
        state: str,
        source: str,
        detail: str,
        camera: str | None,
        bubble: str = "",
        bubbles: list[str] | None = None,
        expected_gen: int | None = None,
        required_current_state: str | None = None,
    ) -> dict | None:
        if expected_gen is not None and self._timer_gen != expected_gen:
            return None
        if required_current_state is not None and self._current.get("state") != required_current_state:
            return None

        clean_bubbles = [str(b).strip()[:140] for b in (bubbles or []) if str(b).strip()][:3]
        clean_bubble = str(bubble or "").strip()[:140]
        if not clean_bubbles and clean_bubble:
            clean_bubbles = [clean_bubble]
        if clean_bubbles and not clean_bubble:
            clean_bubble = clean_bubbles[0]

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

    def _apply_and_broadcast(
        self,
        state: str,
        source: str,
        detail: str,
        camera: str | None,
        bubble: str = "",
        bubbles: list[str] | None = None,
    ):
        with self._lock:
            return self._apply_and_broadcast_locked(
                state, source, detail, camera, bubble=bubble, bubbles=bubbles
            )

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

        safe_ttl = _sanitize_duration(ttl) if ttl is not None else 0.0
        with self._lock:
            self._timer_gen += 1
            gen = self._timer_gen
            self._cancel_timer_locked()
            payload = self._apply_and_broadcast_locked(
                state, source, detail, camera, bubble=bubble, bubbles=bubbles
            )
            if safe_ttl > 0.0:
                def _decay():
                    with self._lock:
                        self._apply_and_broadcast_locked(
                            next_state,
                            "auto-decay",
                            "",
                            None,
                            bubble="",
                            bubbles=[],
                            expected_gen=gen,
                        )
                self._arm_timer_locked(safe_ttl, _decay)

        return payload

    def uia_watch_status(self) -> tuple[bool, int, int]:
        with self._lock:
            if self._turn_active and (time.time() - self._turn_started_at) > 240.0:
                self._turn_active = False
            return self._turn_active, self._turn_epoch, self._baseline_epoch

    def mark_turn_activity(self, new_turn: bool = False, bump_baseline: bool = False):
        with self._lock:
            self._turn_active = True
            self._turn_started_at = time.time()
            if new_turn:
                self._turn_epoch += 1
                self._uia_stream_active = False
                self._uia_stream_started_at = 0.0
                self._uia_stream_bubbles = []
            elif bump_baseline:
                self._baseline_epoch += 1
                self._uia_stream_active = False
                self._uia_stream_bubbles = []

    def mark_turn_ended(self):
        with self._lock:
            self._turn_active = False

    @staticmethod
    def _norm_head(s: str) -> str:
        return "".join(s.split())[:22]

    def _filter_announced_locked(self, bubbles: list[str]) -> list[str]:
        now = time.time()
        self._announced_heads = [(ts, h) for (ts, h) in self._announced_heads if (now - ts) <= 90.0]
        seen = {h for _, h in self._announced_heads}
        out: list[str] = []
        for b in bubbles:
            h = self._norm_head(b)
            if len(h) >= 8 and h in seen:
                continue
            if len(h) >= 8:
                self._announced_heads.append((now, h))
                seen.add(h)
            out.append(b)
        return out

    def filter_new_bubbles(self, bubbles: list[str]) -> list[str]:
        with self._lock:
            return self._filter_announced_locked(bubbles)

    def on_uia_stream_update(self, bubbles: list[str], is_final: bool = False):
        clean = [str(b).strip()[:140] for b in (bubbles or []) if str(b).strip()][:3]
        with self._lock:
            if not self._turn_active:
                return
            now = time.time()
            self._turn_started_at = now
            already_resp = self._current.get("state") == "responding"
            cur_b = self._current.get("bubbles") or []
            if already_resp and (clean == cur_b or not clean) and not is_final:
                return
            newly = self._filter_announced_locked(clean)
            if clean and not newly:
                if is_final and (already_resp or self._uia_stream_active):
                    self._timer_gen += 1
                    gen = self._timer_gen
                    if already_resp:
                        self._current["detail"] = "replying"
                    else:
                        self._apply_and_broadcast_locked(
                            "responding", "uia-stream", "replying", None, bubble="", bubbles=[]
                        )
                else:
                    return
            else:
                if not self._uia_stream_active:
                    self._uia_stream_active = True
                    self._uia_stream_started_at = now
                if clean:
                    self._uia_stream_bubbles = list(clean)
                self._timer_gen += 1
                gen = self._timer_gen
                detail = "replying" if is_final else "streaming"
                self._apply_and_broadcast_locked(
                    "responding",
                    "uia-stream",
                    detail,
                    None,
                    bubble=newly[0] if newly else "",
                    bubbles=newly,
                )

            decay_sec = 1.4 if is_final else 4.8

            def _uia_decay():
                if is_final:
                    with self._lock:
                        if self._timer_gen != gen or self._current.get("state") != "responding":
                            return
                    self.set_sequence(
                        [
                            {"state": "done", "duration": 3.8, "detail": "done"},
                            {"state": "idle", "detail": ""},
                        ],
                        source="uia-finish",
                        detail="done",
                    )
                else:
                    with self._lock:
                        res = self._apply_and_broadcast_locked(
                            "working",
                            "uia-stream",
                            "",
                            None,
                            bubble="",
                            bubbles=[],
                            expected_gen=gen,
                            required_current_state="responding",
                        )
                        if res is not None:
                            self._timer_gen += 1
                            ng = self._timer_gen
                            def _work_safety():
                                with self._lock:
                                    self._apply_and_broadcast_locked(
                                        "idle", "auto-decay", "", None, bubble="", bubbles=[], expected_gen=ng
                                    )
                            self._arm_timer_locked(300.0, _work_safety)

            self._arm_timer_locked(decay_sec, _uia_decay)

    def on_uia_waiting_state(self, waiting: bool, detail: str = "", bubble: str = ""):
        with self._lock:
            if not self._turn_active:
                return
            self._turn_started_at = time.time()
            if waiting:
                if self._current.get("state") == "waiting" and (
                    self._current.get("detail") == detail or self._current.get("source") == "watcher"
                ):
                    return
                self._timer_gen += 1
                self._cancel_timer_locked()
                self._apply_and_broadcast_locked(
                    "waiting",
                    "uia-wait",
                    detail,
                    None,
                    bubble=bubble,
                    bubbles=[bubble] if bubble else [],
                )
            elif self._current.get("state") == "waiting":
                self._timer_gen += 1
                gen = self._timer_gen
                self._apply_and_broadcast_locked(
                    "working",
                    "uia-wait",
                    "resumed",
                    None,
                    bubble="",
                    bubbles=[],
                )
                def _work_safety():
                    with self._lock:
                        self._apply_and_broadcast_locked(
                            "idle", "auto-decay", "", None, bubble="", bubbles=[], expected_gen=gen
                        )
                self._arm_timer_locked(300.0, _work_safety)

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
            return self._filter_announced_locked(sents)

    def record_announced_reply_key(self, key: str):
        if not key:
            return
        with self._lock:
            self._last_reply_key = key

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
            self._apply_and_broadcast_locked(
                "responding", src, detail, camera, bubble=clean[0], bubbles=clean
            )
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
            if not isinstance(st, dict):
                raise ValueError("Each sequence step must be a JSON object")
            if st.get("state") not in VALID_STATES:
                raise ValueError(f"Invalid state in sequence: {st.get('state')}")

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

        with self._lock:
            self._timer_gen += 1
            gen = self._timer_gen
            self._cancel_timer_locked()
            uia_was_streamed = self._uia_stream_active
            uia_elapsed = max(0.0, time.time() - self._uia_stream_started_at) if uia_was_streamed else 0.0
            uia_cached_bubbles = list(self._uia_stream_bubbles)
            if source == "hook:Stop":
                self._uia_stream_active = False
                self._uia_stream_started_at = 0.0
                self._uia_stream_bubbles = []
            if not first_bubbles and first_need_extract and uia_cached_bubbles:
                first_bubbles = list(uia_cached_bubbles)
            first_payload = self._apply_and_broadcast_locked(
                first["state"],
                source,
                first.get("detail", detail),
                first.get("camera"),
                bubble=first_bubbles[0] if first_bubbles else "",
                bubbles=first_bubbles,
            )

        stop_fast_finish = source == "hook:Stop" and uia_was_streamed and uia_elapsed >= 0.4

        if len(steps) > 1 or (first_need_extract and not first_bubbles):
            def _runner():
                nonlocal first_bubbles
                for idx, step in enumerate(steps):
                    dur = _sanitize_duration(step.get("duration", 0))
                    step_bubbles = first_bubbles if idx == 0 else _resolve_bubbles(step)
                    if idx > 0:
                        with self._lock:
                            applied = self._apply_and_broadcast_locked(
                                step["state"],
                                source,
                                step.get("detail", ""),
                                step.get("camera"),
                                bubble=step_bubbles[0] if step_bubbles else "",
                                bubbles=step_bubbles,
                                expected_gen=gen,
                            )
                            if applied is None:
                                return

                    # Keep post-stream responding hold short (bubbles stay readable independently)
                    if step["state"] == "responding" and dur > 0:
                        if idx == 0 and stop_fast_finish:
                            dur = 1.2 if len(step_bubbles) > len(uia_cached_bubbles) else 0.7
                        else:
                            min_dur = max(dur, _sanitize_duration(step.get("minDuration", dur)))
                            if len(step_bubbles) >= 2:
                                dur = max(dur, min_dur + 0.35 * (len(step_bubbles) - 1))
                            else:
                                dur = max(dur, min_dur)

                    if idx < len(steps) - 1 and dur > 0:
                        start_t = time.time()
                        end = start_t + dur
                        retry_deadline = start_t + 1.4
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
                                    end = max(end, now_t + 1.5)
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
        self._hot_paths: list[str] = []
        self._last_full_scan = 0.0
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

    @staticmethod
    def _parse_latest_step_from_raw(raw: str) -> dict | None:
        done_tool_results = 0
        for ln in reversed(raw.splitlines()):
            ln = ln.strip()
            if not ln:
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict):
                continue
            typ = obj.get("type")
            src = obj.get("source")
            status = obj.get("status")
            if typ == "USER_INPUT" or src == "USER_EXPLICIT":
                return {"_kind": "user", "step_index": obj.get("step_index", ""), "created_at": obj.get("created_at", "")}
            if typ == "SYSTEM_MESSAGE" and done_tool_results == 0:
                if "was canceled" not in str(obj.get("content") or ""):
                    return {"_kind": "system", "step_index": obj.get("step_index", ""), "created_at": obj.get("created_at", "")}
                continue
            if typ in ("GENERIC", "TOOL_RESULT") and status == "DONE":
                done_tool_results += 1
                continue
            if typ == "PLANNER_RESPONSE":
                tcs = obj.get("tool_calls")
                tc_count = len(tcs) if isinstance(tcs, list) else 0
                out = dict(obj)
                out["_kind"] = "planner"
                out["_all_tools_done"] = tc_count > 0 and done_tool_results >= tc_count
                return out
        return None

    def _read_latest_planner_step(self, path: str) -> dict | None:
        try:
            with open(path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                fast_bytes = 16384
                f.seek(max(0, size - fast_bytes))
                fast_raw = f.read().decode("utf-8", errors="ignore")
                parsed = self._parse_latest_step_from_raw(fast_raw)
                if parsed is not None or size <= fast_bytes:
                    return parsed
                f.seek(max(0, size - 262144))
                full_raw = f.read().decode("utf-8", errors="ignore")
                return self._parse_latest_step_from_raw(full_raw)
        except OSError:
            return None

    def _scan_transcripts(self):
        now = time.time()
        hot_window_sec = 600.0
        full_interval = 4.0 if not self._hot_paths else 12.0
        do_full_scan = (not self._initial_seeded) or ((now - self._last_full_scan) >= full_interval)
        if do_full_scan:
            pattern = os.path.join(self.brain_root, "*", ".system_generated", "logs", "transcript.jsonl")
            scan_paths = glob.glob(pattern)
            self._last_full_scan = now
            live_set = set(scan_paths)
            for stale in list(self._mtimes.keys()):
                if stale not in live_set:
                    self._mtimes.pop(stale, None)
                    self._seen_keys.pop(stale, None)
        else:
            scan_paths = list(self._hot_paths)

        refreshed_hot: list[str] = []
        for path in scan_paths:
            try:
                mt = os.path.getmtime(path)
            except OSError:
                continue
            if (now - mt) <= hot_window_sec:
                refreshed_hot.append(path)
            prev = self._mtimes.get(path)
            if prev is None and not self._initial_seeded:
                # Seed baseline on initial server startup; skip parsing stale logs (>180s)
                self._mtimes[path] = mt
                if (now - mt) <= 180.0:
                    latest = self._read_latest_planner_step(path)
                    if latest is not None:
                        phase = latest.get("_kind", "planner") + ("_done" if latest.get("_all_tools_done") else "")
                        self._seen_keys[path] = f"{phase}|{self._step_signature(latest)}"
                continue

            if prev is not None and mt <= prev + 0.005:
                continue
            self._mtimes[path] = mt
            if path not in refreshed_hot:
                refreshed_hot.append(path)

            latest = self._read_latest_planner_step(path)
            if latest is None:
                continue
            kind = latest.get("_kind", "planner")
            all_tools_done = bool(latest.get("_all_tools_done", False))
            phase = kind + ("_done" if all_tools_done else "")
            sig = f"{phase}|{self._step_signature(latest)}"
            if sig == self._seen_keys.get(path):
                continue
            self._seen_keys[path] = sig

            cur_snap = self.hub.snapshot()
            recent_tool_err = (
                cur_snap.get("state") == "error"
                and cur_snap.get("source") == "hook:PostToolUse"
                and (time.time() - float(cur_snap.get("updatedAt") or 0.0)) < 2.2
            )

            if kind == "user":
                self.hub.mark_turn_activity(new_turn=True, bump_baseline=False)
                if not recent_tool_err and cur_snap.get("state") != "thinking":
                    self.hub.set_state("thinking", source="watcher", detail="user prompt", ttl=300.0, next_state="idle")
                continue

            if kind == "system":
                self.hub.mark_turn_activity(new_turn=False, bump_baseline=True)
                if not recent_tool_err and cur_snap.get("state") not in ("thinking", "responding", "done"):
                    self.hub.set_state("thinking", source="watcher", detail="processing update", ttl=300.0, next_state="idle")
                continue

            tool_calls = latest.get("tool_calls")
            has_tools = isinstance(tool_calls, list) and len(tool_calls) > 0
            raw_content = latest.get("content") or latest.get("response") or ""
            sentences: list[str] = []
            if isinstance(raw_content, str) and raw_content.strip() and not raw_content.lstrip().startswith("Created At:"):
                sentences = _extract_reply_sentences(raw_content, max_sentences=3, max_chars=96)

            norm_path = _norm_reply_path(path)
            if has_tools:
                if all_tools_done:
                    self.hub.mark_turn_activity(new_turn=False, bump_baseline=True)
                    if sentences:
                        step_idx = latest.get("step_index", "")
                        created_at = latest.get("created_at", "")
                        self.hub.record_announced_reply_key(f"{norm_path}#{step_idx}:{created_at}:{sentences[0][:28]}")
                    if not recent_tool_err and cur_snap.get("state") not in ("thinking", "responding", "done"):
                        self.hub.set_state("thinking", source="watcher", detail="analyzing results", ttl=300.0, next_state="idle")
                    continue

                self.hub.mark_turn_activity(new_turn=False, bump_baseline=True)
                tool_name = self._pick_tool_name(tool_calls)
                if tool_name in ("ask_question", "request_review"):
                    q_bubble = "어떻게 진행할까요? 선택을 기다리고 있어요!"
                    for tc in tool_calls:
                        if isinstance(tc, dict) and tc.get("name") == "ask_question":
                            args = tc.get("arguments") or tc.get("args") or {}
                            if isinstance(args, str):
                                try:
                                    args = json.loads(args)
                                except json.JSONDecodeError:
                                    args = {}
                            qs = args.get("questions") if isinstance(args, dict) else None
                            if isinstance(qs, list) and qs and isinstance(qs[0], dict) and qs[0].get("question"):
                                sents = _extract_reply_sentences(str(qs[0]["question"]), max_sentences=1, max_chars=90)
                                if sents:
                                    q_bubble = sents[0]
                            break
                    self.hub.set_state(
                        "waiting",
                        source="watcher",
                        detail=tool_name,
                        bubble=q_bubble,
                        ttl=300.0,
                        next_state="idle",
                    )
                    continue
                if recent_tool_err:
                    continue
                tool_bubble = TOOL_BUBBLES.get(tool_name, f"{tool_name} 실행 중...")
                fresh_mid = []
                if sentences:
                    step_idx = latest.get("step_index", "")
                    created_at = latest.get("created_at", "")
                    self.hub.record_announced_reply_key(f"{norm_path}#{step_idx}:{created_at}:{sentences[0][:28]}")
                    fresh_mid = self.hub.filter_new_bubbles(sentences)
                if fresh_mid:
                    mid_dur = max(1.4, 1.1 + 0.3 * len(fresh_mid))
                    self.hub.set_sequence(
                        [
                            {
                                "state": "responding",
                                "duration": mid_dur,
                                "minDuration": 1.4,
                                "detail": "summary",
                                "bubbles": fresh_mid,
                            },
                            {
                                "state": "working",
                                "duration": 300.0,
                                "detail": tool_name,
                                "bubble": tool_bubble,
                            },
                            {"state": "idle", "detail": ""},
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
                # Pure text reply (no tool calls): end UIA active-turn polling and transition
                # cleanly through `responding -> done -> idle` unless Stop / final UIA already owns it.
                self.hub.mark_turn_ended()
                step_idx = latest.get("step_index", "")
                created_at = latest.get("created_at", "")
                self.hub.record_announced_reply_key(f"{norm_path}#{step_idx}:{created_at}:{sentences[0][:28]}")
                fresh_final = self.hub.filter_new_bubbles(sentences)
                cur = self.hub.snapshot()
                cur_state = cur.get("state", "")
                cur_src = cur.get("source", "")
                cur_det = cur.get("detail", "")
                already_finishing = cur_state == "done" or (
                    cur_state == "responding"
                    and (cur_src == "hook:Stop" or (cur_src == "uia-stream" and cur_det == "replying"))
                )
                if already_finishing:
                    if fresh_final:
                        self.hub.enrich_active_responding(fresh_final)
                elif fresh_final:
                    if not (cur_src == "hook:Stop" and self.hub.enrich_active_responding(fresh_final)):
                        self.hub.set_sequence(
                            [
                                {
                                    "state": "responding",
                                    "duration": 2.0,
                                    "minDuration": 1.4,
                                    "detail": "replying",
                                    "bubbles": fresh_final,
                                },
                                {"state": "done", "duration": 3.8, "detail": "done"},
                                {"state": "idle", "detail": ""},
                            ],
                            source="watcher",
                            detail="replying",
                            transcript_path=path,
                        )
                elif cur_state in ("responding", "working", "thinking"):
                    steps = []
                    if cur_state == "responding":
                        steps.append({"state": "responding", "duration": 0.9, "minDuration": 0.9, "detail": "replying"})
                    steps.append({"state": "done", "duration": 3.8, "detail": "done"})
                    steps.append({"state": "idle", "detail": ""})
                    self.hub.set_sequence(steps, source="watcher", detail="done", transcript_path=path)
        self._hot_paths = refreshed_hot
        self._initial_seeded = True

    def run(self):
        while not self._stop.is_set():
            try:
                if os.path.isdir(self.brain_root):
                    self._scan_transcripts()
            except Exception:
                pass
            self._stop.wait(self.poll_interval)


_UIA_STEP_STATUS = {"Done", "In progress", "Not started", "Skipped", "Failed", "Pending"}
_UIA_CHROME_EXACT = {
    "Agent working", "Agent said", "Working", "Thinking", "Thinking...", "Action required",
    "Scroll to Top", "Scroll to Bottom", "Review", "Copy", "Fork Conversation",
    "Good response", "Bad response", "Undo to this point", "Show more", "Show less",
    "Show output", "Hide output", "Always run",
    "Expand", "Collapse", "Accept", "Reject", "Allow", "Allow Once",
    "Allow for this conversation", "Always Allow", "Approve", "Deny",
    "Ask", "Proceed", "Submit", "Skip", "Other", "Select an option",
    "Needs approval", "Waiting for approval", "Waiting for input",
    "Cancel", "Cancel (Ctrl+D)", "Just now", "View", "Open", "Message input",
    "Add Context", "Send", "Planning", "Fast", "Conversation mode", "Attach",
    "Model", "Review Changes", "Files With Changes", "Accept all", "Reject all",
}
_UIA_ELAPSED_RE = re.compile(r"^(\d+h\s*)?(\d+m\s*)?\d+s$")
_UIA_WORKED_RE = re.compile(r"^(Worked|Thought) for (\d+h\s*)?(\d+m\s*)?\d+[smh]?(\s*[>›▾⌄])?$")
_UIA_NOISE_RE = re.compile(
    r"^(Worked|Thought) for (\d+h\s*)?(\d+m\s*)?\d+[smh]?(\s*[>›▾⌄])?$"
    r"|^\d+/\d+\s+steps?$|^\d+\s+files?\s+changed$|^[+-]\d+$|^\d+[smhdw]\s+ago$"
)
_UIA_TOOL_LOG_RE = re.compile(
    r"^(Preparing|Generating|Analyzing|Reading|Editing|Writing|Searching|Listing|Checking|Inspecting|Building|Testing|Verifying|Compiling|Loading|Saving|Updating|Running|Thinking|Planning|Working|Analyzed|Read|Viewed|Edited|Modified|Updated|Created|Wrote|Deleted|Removed|Ran|Executed|Searched|Listed|Inspected|Checked|Found|Opened|Fetched|Relocated|Background command|Command exited|Exit code|Ran command|Ran background command)\b"
)
_UIA_TOOLTIP_RE = re.compile(
    r"^(Select model|Switch model|Current model|Model:|Add Context|Conversation mode|Planning mode|Fast mode|Ask anything|Type a message|Queue message|Send message)\b",
    re.IGNORECASE,
)
_UIA_LINE_REF_RE = re.compile(r"(#L\d+|L#\d+|\bL\d+-L?\d+)")
_UIA_TERM_RE = re.compile(r"[.!?。！？]$")
_UIA_CONTINUATION_PREFIXES = (
    ")", "]", "}", ",", ".", ":", ";", "!", "?",
    "에서", "으로", "에는", "에도", "까지", "부터", "처럼",
    "의", "은", "는", "이", "가", "을", "를", "에", "로", "와", "과", "도", "만",
)

_PS_UIA_WORKER = r"""
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Win32UiaHelper { [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }'
$docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
$cachedHwnd = [IntPtr]::Zero
$cachedTp = $null
function Resolve-DocTp($hwnd) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $docs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docCond)
    $fb = $null
    for ($i = 0; $i -lt $docs.Count; $i++) {
      $d = $docs[$i]
      $tp = $null
      if (-not $d.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) { continue }
      try {
        $s = $tp.DocumentRange.GetText(64)
        if ([string]::IsNullOrWhiteSpace($s)) { continue }
      } catch { continue }
      if (-not [string]::IsNullOrWhiteSpace($d.Current.Name)) { return $tp }
      if ($null -eq $fb) { $fb = $tp }
    }
    return $fb
  } catch { return $null }
}
while ($null -ne ($cmd = [Console]::In.ReadLine())) {
  if ($cmd -eq "QUIT") { break }
  if ($cmd -eq "CLEAR") { $cachedHwnd = [IntPtr]::Zero; $cachedTp = $null; [Console]::Out.WriteLine(""); continue }
  $outText = ""
  try {
    $p = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($p) {
      $h = $p.MainWindowHandle
      if ([Win32UiaHelper]::IsWindowVisible($h) -and -not [Win32UiaHelper]::IsIconic($h)) {
        if ($h -ne $cachedHwnd -or $null -eq $cachedTp) { $cachedHwnd = $h; $cachedTp = Resolve-DocTp $h }
        if ($null -ne $cachedTp) {
          try { $outText = $cachedTp.DocumentRange.GetText(-1) } catch {
            $cachedTp = Resolve-DocTp $h
            if ($null -ne $cachedTp) { try { $outText = $cachedTp.DocumentRange.GetText(-1) } catch {} }
          }
        }
      }
    }
  } catch {}
  $b64 = if ($outText) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($outText)) } else { "" }
  [Console]::Out.WriteLine($b64)
  [Console]::Out.Flush()
}
"""


def _uia_parse_active_turn(doc_text: str) -> tuple[str, bool, str | None, bool, str] | None:
    raw_lines = doc_text.replace("\r\n", "\n").split("\n")
    explicit_input_idx = None
    for idx in range(len(raw_lines) - 1, -1, -1):
        t = raw_lines[idx].strip()
        if t == "Message input" or t.startswith(("Ask anything,", "Review Changes", "Files With Changes")):
            explicit_input_idx = idx
            break
    add_context_idx = None
    for idx in range(len(raw_lines) - 1, -1, -1):
        if raw_lines[idx].strip() in ("Add Context", "Conversation mode"):
            add_context_idx = idx
            break
    if explicit_input_idx is not None and add_context_idx is not None:
        if explicit_input_idx <= add_context_idx:
            end_idx, composer_has_draft = explicit_input_idx, False
        else:
            end_idx, composer_has_draft = add_context_idx, True
    elif explicit_input_idx is not None:
        end_idx, composer_has_draft = explicit_input_idx, False
    elif add_context_idx is not None:
        end_idx, composer_has_draft = add_context_idx, True
    else:
        end_idx, composer_has_draft = len(raw_lines), False
    chat = raw_lines[:end_idx]

    you_idx = -1
    for idx in range(len(chat) - 1, -1, -1):
        if chat[idx].strip() == "You said":
            you_idx = idx
            break
    if you_idx < 0:
        return None
    turn = chat[you_idx + 1 :]

    agent_rel = -1
    for idx in range(len(turn) - 1, -1, -1):
        if turn[idx].strip() in ("Agent working", "Agent said"):
            agent_rel = idx
            break
    if agent_rel < 0:
        return None
    is_agent_said = turn[agent_rel].strip() == "Agent said"

    prompt_sig = " ".join(
        s.strip()
        for s in turn[:agent_rel]
        if s.strip() and s.strip() not in _UIA_CHROME_EXACT and not _UIA_NOISE_RE.match(s.strip())
    )[:80]

    agent_raw_full = turn[agent_rel + 1 :]
    latest_work_idx = -1
    for idx in range(len(agent_raw_full) - 1, -1, -1):
        if _UIA_WORKED_RE.match(agent_raw_full[idx].strip()):
            latest_work_idx = idx
            break
    agent_raw = agent_raw_full[latest_work_idx + 1 :] if latest_work_idx >= 0 else agent_raw_full
    if is_agent_said:
        for idx in range(len(agent_raw) - 1, -1, -1):
            if agent_raw[idx].strip() in ("Good response", "Bad response", "Fork Conversation"):
                agent_raw = agent_raw[:idx]
                composer_has_draft = False
                break
    waiting_kind: str | None = None
    if not is_agent_said:
        stripped = {ln.strip() for ln in agent_raw}
        has_allow = bool(stripped & {"Allow", "Always Allow", "Allow Once", "Allow for this conversation", "Approve", "Accept", "Proceed"})
        has_deny = bool(stripped & {"Deny", "Reject"})
        has_submit = "Submit" in stripped or any(t.startswith("Submit ") for t in stripped)
        has_choice_aux = bool(stripped & {"Skip", "Other", "Select an option"}) or any(
            t.startswith("Other (") for t in stripped
        )
        explicit_perm = bool(stripped & {"Action required", "Needs approval", "Waiting for approval"})
        explicit_choice = bool(stripped & {"Waiting for input", "Waiting for your response"}) or any(
            t.startswith(("Waiting for user input", "Waiting for input"))
            or (t.startswith("Asking ") and (t.endswith(" question") or t.endswith(" questions")))
            for t in stripped
        )
        sidebar_action_req = any(ln.strip() == "Action required" for ln in raw_lines[end_idx:])
        if explicit_choice or (has_submit and has_choice_aux):
            waiting_kind = "choice"
        elif explicit_perm or (has_allow and has_deny) or sidebar_action_req:
            waiting_kind = "permission"

    # Merge inline file-link chip lines (\uFFFC)
    merged: list[str] = []
    i = 0
    while i < len(agent_raw):
        cur = agent_raw[i].strip()
        if cur == "\ufffc":
            if i + 1 < len(agent_raw):
                chip = agent_raw[i + 1].replace("\ufffc", "").strip()
                nxt = agent_raw[i + 2].replace("\ufffc", "").strip() if i + 2 < len(agent_raw) else ""
                prev_open = bool(
                    merged
                    and (
                        merged[-1].endswith("(")
                        or merged[-1].endswith("[")
                        or merged[-1].endswith(" ")
                        or any(nxt.startswith(p) for p in _UIA_CONTINUATION_PREFIXES)
                    )
                )
                if prev_open and chip and len(chip) <= 48 and chip not in _UIA_CHROME_EXACT:
                    merged[-1] += chip
                    i += 2
                    if nxt and any(nxt.startswith(p) for p in _UIA_CONTINUATION_PREFIXES):
                        merged[-1] += nxt
                        i += 1
                    continue
            i += 1
            continue
        cleaned = cur.replace("\ufffc", "").strip()
        if cleaned:
            merged.append(cleaned)
        i += 1

    body: list[str] = []
    i = 0
    while i < len(merged):
        line = merged[i]
        if (
            not line
            or line in _UIA_STEP_STATUS
            or line in _UIA_CHROME_EXACT
            or _UIA_ELAPSED_RE.match(line)
            or _UIA_NOISE_RE.match(line)
            or _UIA_TOOLTIP_RE.match(line)
            or line.startswith(("Waiting for user input", "Other ("))
            or (line.startswith("Asking ") and (line.endswith(" question") or line.endswith(" questions")))
            or (
                len(line) < 120
                and not _UIA_TERM_RE.search(line)
                and (_UIA_TOOL_LOG_RE.match(line) or _UIA_LINE_REF_RE.search(line))
            )
        ):
            i += 1
            continue
        if i + 1 < len(merged):
            nxt = merged[i + 1]
            if nxt in _UIA_STEP_STATUS:
                i += 2
                continue
            if _UIA_ELAPSED_RE.match(nxt) and len(line) < 95 and not _UIA_TERM_RE.search(line):
                i += 2
                continue
        body.append(line)
        i += 1

    return prompt_sig, is_agent_said, waiting_kind, composer_has_draft, "\n".join(body).strip()


class UiaStreamWatcher(threading.Thread):
    """Scoped lightweight Windows UI Automation streaming detector for bridge/server.py."""

    def __init__(self, hub: StateHub, poll_interval: float = 0.40):
        super().__init__(daemon=True)
        self.hub = hub
        self.poll_interval = poll_interval
        self._stop = threading.Event()
        self._proc: subprocess.Popen | None = None

    def stop(self):
        self._stop.set()
        self._close_worker()

    def _close_worker(self):
        proc = self._proc
        self._proc = None
        if proc is not None:
            try:
                if proc.stdin:
                    proc.stdin.write("QUIT\n")
                    proc.stdin.flush()
            except Exception:
                pass
            for pipe in (proc.stdin, proc.stdout):
                try:
                    if pipe:
                        pipe.close()
                except Exception:
                    pass
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=0.5)
                except Exception:
                    pass

    def _ensure_worker(self) -> subprocess.Popen | None:
        if os.name != "nt":
            return None
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        try:
            encoded = base64.b64encode(_PS_UIA_WORKER.encode("utf-16le")).decode("ascii")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self._proc = subprocess.Popen(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                bufsize=1,
                creationflags=flags,
            )
            return self._proc
        except Exception:
            self._proc = None
            return None

    def _poll_doc_text(self, cmd: str = "POLL") -> str:
        proc = self._ensure_worker()
        if proc is None or proc.stdin is None or proc.stdout is None:
            return ""
        out_q: queue.Queue = queue.Queue(maxsize=1)

        def _read_line():
            try:
                out_q.put(proc.stdout.readline())
            except Exception:
                out_q.put(None)

        try:
            proc.stdin.write(cmd + "\n")
            proc.stdin.flush()
            reader = threading.Thread(target=_read_line, daemon=True)
            reader.start()
            raw_line = out_q.get(timeout=2.5)
            if not raw_line:
                return ""
            line = raw_line.strip()
            if not line:
                return ""
            return base64.b64decode(line).decode("utf-8", errors="ignore")
        except Exception:
            self._close_worker()
            return ""

    def run(self):
        if os.name != "nt":
            return
        last_turn_epoch = 0
        last_baseline_epoch = 0
        last_prompt_sig = ""
        prev_turn_prompt_sig = ""
        last_completed_prompt_sig = ""
        last_completed_text = ""
        seen_working_this_turn = False
        baseline_text = ""
        prev_delta_len = 0
        stream_triggered = False
        sent_responding = False
        last_waiting_kind: str | None = None
        last_sent_bubbles: list[str] = []
        turn_completed_seen = False
        was_active = False

        while not self._stop.is_set():
            active, turn_epoch, baseline_epoch = self.hub.uia_watch_status()
            if not active:
                if was_active:
                    was_active = False
                    if last_prompt_sig:
                        prev_turn_prompt_sig = last_prompt_sig
                    seen_working_this_turn = False
                    prev_delta_len = 0
                    stream_triggered = False
                    sent_responding = False
                    last_waiting_kind = None
                    last_sent_bubbles = []
                    baseline_text = ""
                    turn_completed_seen = False
                    if self._proc is not None:
                        self._poll_doc_text("CLEAR")
                self._stop.wait(0.28)
                continue

            if not was_active or turn_epoch != last_turn_epoch:
                was_active = True
                last_turn_epoch = turn_epoch
                last_baseline_epoch = baseline_epoch
                if last_prompt_sig:
                    prev_turn_prompt_sig = last_prompt_sig
                seen_working_this_turn = False
                prev_delta_len = 0
                stream_triggered = False
                sent_responding = False
                last_waiting_kind = None
                last_sent_bubbles = []
                baseline_text = ""
                turn_completed_seen = False

            need_baseline = baseline_epoch != last_baseline_epoch
            doc_text = self._poll_doc_text("POLL")
            if doc_text:
                parsed = _uia_parse_active_turn(doc_text)
                if parsed:
                    prompt_sig, is_agent_said, waiting_kind, composer_has_draft, clean_text = parsed
                    if is_agent_said and (
                        (not seen_working_this_turn)
                        or (last_completed_prompt_sig and prompt_sig == last_completed_prompt_sig)
                        or (last_completed_text and clean_text == last_completed_text)
                        or (prev_turn_prompt_sig and prompt_sig == prev_turn_prompt_sig)
                    ):
                        if prompt_sig and not last_completed_prompt_sig:
                            last_completed_prompt_sig = prompt_sig
                        if clean_text and not last_completed_text:
                            last_completed_text = clean_text
                        self._stop.wait(0.22)
                        continue
                    if not is_agent_said:
                        seen_working_this_turn = True
                    if prompt_sig and prompt_sig != last_prompt_sig:
                        last_prompt_sig = prompt_sig
                        baseline_text = ""
                        prev_delta_len = 0
                        stream_triggered = False
                        sent_responding = False
                        last_waiting_kind = None
                        last_sent_bubbles = []
                        turn_completed_seen = False
                    if turn_completed_seen and is_agent_said:
                        self._stop.wait(self.poll_interval)
                        continue
                    if need_baseline:
                        last_baseline_epoch = baseline_epoch
                        baseline_text = clean_text
                        prev_delta_len = 0
                        stream_triggered = False
                        sent_responding = False
                        last_waiting_kind = None
                        last_sent_bubbles = []
                        turn_completed_seen = False
                    elif waiting_kind:
                        if waiting_kind != last_waiting_kind:
                            last_waiting_kind = waiting_kind
                            if baseline_text and clean_text.startswith(baseline_text):
                                w_delta = clean_text[len(baseline_text) :].lstrip()
                            else:
                                w_delta = clean_text
                            w_src = w_delta if w_delta else clean_text
                            w_lines = [ln.strip() for ln in w_src.splitlines() if len(ln.strip()) >= 4]
                            q_line = next((ln for ln in reversed(w_lines) if ln.endswith(("?", "？"))), None)
                            if q_line:
                                sents = _extract_reply_sentences(q_line, max_sentences=1, max_chars=90)
                                bub = sents[0] if sents else q_line[:90]
                            elif w_lines:
                                sents = _extract_reply_sentences(w_lines[-1], max_sentences=1, max_chars=76)
                                head = sents[0] if sents else w_lines[-1][:76]
                                bub = f"{head} 진행할까요?" if waiting_kind == "permission" else head
                            else:
                                bub = (
                                    "어떻게 진행할까요? 선택을 기다리고 있어요!"
                                    if waiting_kind == "choice"
                                    else "이 작업을 진행해도 될까요? 승인해 주세요!"
                                )
                            self.hub.on_uia_waiting_state(True, waiting_kind, bub)
                    else:
                        if last_waiting_kind is not None:
                            last_waiting_kind = None
                            self.hub.on_uia_waiting_state(False)
                            baseline_text = clean_text
                            prev_delta_len = 0
                            if is_agent_said:
                                turn_completed_seen = True
                                if prompt_sig:
                                    last_completed_prompt_sig = prompt_sig
                                if clean_text:
                                    last_completed_text = clean_text
                                self.hub.mark_turn_ended()
                            self._stop.wait(self.poll_interval)
                            continue
                        if composer_has_draft:
                            self._stop.wait(self.poll_interval)
                            continue
                        if baseline_text and clean_text.startswith(baseline_text):
                            delta = clean_text[len(baseline_text) :].lstrip()
                        elif baseline_text and baseline_text[-40:] in clean_text:
                            idx = clean_text.rfind(baseline_text[-40:])
                            delta = clean_text[idx + len(baseline_text[-40:]) :].lstrip()
                        else:
                            delta = clean_text

                        dlen = len(delta)
                        if dlen > 0:
                            grew = prev_delta_len > 0 and dlen > prev_delta_len and dlen >= 10
                            substantial = (
                                dlen >= 24 and (is_agent_said or bool(_UIA_TERM_RE.search(delta)))
                            ) or (is_agent_said and dlen >= 4)
                            if not stream_triggered and (grew or substantial):
                                stream_triggered = True
                            if stream_triggered:
                                all_s = _extract_reply_sentences(delta, max_sentences=3, max_chars=96)
                                if is_agent_said:
                                    ready = all_s
                                else:
                                    ready = [
                                        s
                                        for idx, s in enumerate(all_s)
                                        if idx + 1 < len(all_s)
                                        or _UIA_TERM_RE.search(s)
                                        or s.endswith("…")
                                        or len(s) >= 76
                                    ]
                                bubbles_changed = bool(ready) and ready != last_sent_bubbles
                                if not sent_responding or bubbles_changed or is_agent_said:
                                    sent_responding = True
                                    if bubbles_changed:
                                        last_sent_bubbles = list(ready)
                                    self.hub.on_uia_stream_update(ready, is_final=is_agent_said)
                        prev_delta_len = dlen
                        if is_agent_said:
                            turn_completed_seen = True
                            if prompt_sig:
                                last_completed_prompt_sig = prompt_sig
                            if clean_text:
                                last_completed_text = clean_text
                            self.hub.mark_turn_ended()

            self._stop.wait(self.poll_interval)


VALID_SKIN_LAYERS = {
    "tail_back", "wing_left", "wing_right", "legs_base", "pelvis_base", "leg_left", "leg_right", "torso_base",
    "arm_left", "arm_right", "neck_collar", "dorsal_fin", "horns",
    "mouth_inner", "jaw_lower", "eye_sclera_l", "eye_sclera_r",
    "eye_iris_l", "eye_iris_r", "eyelid_l", "eyelid_r", "head_base", "brow_l", "brow_r",
}


def _skin_roots() -> list[str]:
    roots = [os.path.join(ROOT_DIR, "skins")]
    appdata = os.environ.get("APPDATA")
    if appdata:
        roots.append(os.path.join(appdata, "AgentCompanion", "skins"))
    else:
        roots.append(os.path.join(os.path.expanduser("~"), ".agent-companion", "skins"))
    return roots


def _is_safe_skin_id(s: str) -> bool:
    return bool(s) and len(s) <= 64 and all((c.isascii() and c.isalnum()) or c in "_-" for c in s) and s != "standard"


def _read_active_skin() -> str | None:
    appdata = os.environ.get("APPDATA")
    base = (
        os.path.join(appdata, "AgentCompanion", "skins")
        if appdata
        else os.path.join(os.path.expanduser("~"), ".agent-companion", "skins")
    )
    marker = os.path.join(base, ".active")
    try:
        with open(marker, "r", encoding="utf-8") as f:
            val = f.read().strip().lower()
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
                internal_layers: dict[str, str] = {}
                for fn in sorted(os.listdir(full)):
                    low = fn.lower()
                    if low.endswith(".webp"):
                        stem, ext = fn[:-5], "webp"
                    elif low.endswith(".png"):
                        stem, ext = fn[:-4], "png"
                    else:
                        continue
                    p = os.path.join(full, fn)
                    ver = int(os.path.getmtime(p)) if os.path.isfile(p) else 0
                    if stem in VALID_SKIN_LAYERS:
                        if ext == "webp" or stem not in layers:
                            layers[stem] = f"/api/skins/{sid}/{stem}.{ext}?v={ver}"
                    elif stem.endswith("_internal") and stem[:-9] in VALID_SKIN_LAYERS:
                        base_layer = stem[:-9]
                        if ext == "webp" or base_layer not in internal_layers:
                            internal_layers[base_layer] = f"/api/skins/{sid}/{stem}.{ext}?v={ver}"
                if not layers and not internal_layers:
                    continue
                label = sid
                character = "mecha_shark"
                meta = os.path.join(full, "skin.json")
                if os.path.isfile(meta):
                    try:
                        with open(meta, "r", encoding="utf-8") as mf:
                            obj = json.load(mf)
                        if isinstance(obj.get("label"), str) and obj["label"].strip():
                            label = obj["label"].strip()[:40]
                        if isinstance(obj.get("character"), str):
                            c_clean = obj["character"].strip().lower()
                            if _is_safe_skin_id(c_clean):
                                character = c_clean
                    except Exception:
                        pass
                found[sid] = {
                    "id": sid,
                    "label": label,
                    "character": character,
                    "layers": layers,
                    "internalLayers": internal_layers,
                }
            elif os.path.isfile(full) and (name.lower().endswith(".png") or name.lower().endswith(".webp")):
                ext = "webp" if name.lower().endswith(".webp") else "png"
                stem = name[: -(len(ext) + 1)]
                sid = stem.lower()
                if not _is_safe_skin_id(sid) or sid in found:
                    continue
                ver = int(os.path.getmtime(full))
                found[sid] = {
                    "id": sid,
                    "label": stem,
                    "character": "mecha_shark",
                    "layers": {"torso_base": f"/api/skins/{sid}/torso_base.{ext}?v={ver}"},
                }
    return list(found.values())


def resolve_external_skin_png(skin_id: str, filename: str) -> str | None:
    sid = skin_id.lower()
    if not _is_safe_skin_id(sid):
        return None
    if filename.endswith(".webp"):
        stem, ext = filename[:-5], "webp"
    elif filename.endswith(".png"):
        stem, ext = filename[:-4], "png"
    else:
        return None
    if stem not in VALID_SKIN_LAYERS and not (stem.endswith("_internal") and stem[:-9] in VALID_SKIN_LAYERS):
        return None
    target_file = f"{stem}.{ext}"
    single_file = f"{sid}.{ext}"
    for root in _skin_roots():
        if not os.path.isdir(root):
            continue
        real_root = os.path.realpath(root)
        try:
            entries = os.listdir(real_root)
        except OSError:
            continue
        for entry in entries:
            full = os.path.realpath(os.path.join(real_root, entry))
            if not full.startswith(real_root + os.sep):
                continue
            if os.path.isdir(full) and entry.lower() == sid:
                try:
                    files = os.listdir(full)
                except OSError:
                    continue
                for fn in files:
                    if fn.lower() == target_file:
                        cand = os.path.realpath(os.path.join(full, fn))
                        if cand.startswith(full + os.sep) and os.path.isfile(cand):
                            return cand
            elif stem == "torso_base" and os.path.isfile(full) and entry.lower() == single_file:
                return full
    return None


_STATIC_ALLOWED_ORIGINS = (
    "http://127.0.0.1",
    "http://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
)


def make_handler(hub: StateHub, directory: str):
    class BridgeHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=directory, **kwargs)

        def log_message(self, format, *args):
            # Keep terminal quiet for routine asset requests; log API traffic cleanly
            if args and isinstance(args[0], str) and "/api/" in args[0]:
                sys.stderr.write(f"[bridge] {args[0]}\n")

        def _allowed_origin(self) -> str | None:
            raw = (self.headers.get("Origin") or "").strip()
            if not raw or "\r" in raw or "\n" in raw:
                return None
            for allowed in _STATIC_ALLOWED_ORIGINS:
                if raw == allowed:
                    return allowed
            for prefix in ("http://127.0.0.1:", "http://localhost:"):
                if raw.startswith(prefix):
                    port_str = raw[len(prefix):]
                    if 1 <= len(port_str) <= 5 and port_str.isascii() and port_str.isdigit():
                        port_num = int(port_str)
                        if 1 <= port_num <= 65535:
                            return f"{prefix}{port_num}"
            return None

        def _send_cors_headers(self):
            origin = self._allowed_origin()
            if origin:
                safe_origin = origin.replace("\r", "").replace("\n", "")
                self.send_header("Access-Control-Allow-Origin", safe_origin)
                self.send_header("Vary", "Origin")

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
            self._send_cors_headers()
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            if self._reject_foreign_origin():
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def list_directory(self, path):
            self.send_error(HTTPStatus.FORBIDDEN, "Directory listing disabled")
            return None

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
                        try:
                            with open(png_path, "rb") as f:
                                data = f.read()
                        except OSError:
                            self._send_json({"error": "Skin file unavailable"}, HTTPStatus.NOT_FOUND)
                            return
                        self.send_response(HTTPStatus.OK)
                        ctype = "image/webp" if fn.lower().endswith(".webp") else "image/png"
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Cache-Control", "no-store")
                        self._send_cors_headers()
                        self.end_headers()
                        self.wfile.write(data)
                        return
                self._send_json({"error": "Skin file not found"}, HTTPStatus.NOT_FOUND)
                return
            # Restrict static file serving strictly to /viewer/ and /assets/ (decode percent-escapes & verify realpath)
            decoded_path = unquote(parsed.path)
            if "\x00" in decoded_path:
                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                return
            norm_path = os.path.normpath(decoded_path.replace("\\", "/")).replace("\\", "/")
            if not (norm_path == "/viewer" or norm_path.startswith("/viewer/") or norm_path.startswith("/assets/")):
                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                return
            resolved_fs = os.path.realpath(self.translate_path(self.path))
            if not any(
                resolved_fs == root or resolved_fs.startswith(root + os.sep)
                for root in _ALLOWED_STATIC_ROOTS
            ):
                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                return
            super().do_GET()

        def do_POST(self):
            if self._reject_foreign_origin():
                return
            parsed = urlparse(self.path)
            if parsed.path == "/api/skins/reload":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = 0
                if 0 < length <= 4096:
                    try:
                        _ = self.rfile.read(length)
                    except OSError:
                        pass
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

            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json({"error": "Invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            if length <= 0 or length > 65536:
                self._send_json({"error": "Invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            try:
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw)
            except Exception as exc:
                self._send_json({"error": f"Invalid JSON: {exc}"}, HTTPStatus.BAD_REQUEST)
                return
            if not isinstance(body, dict):
                self._send_json({"error": "JSON payload must be an object"}, HTTPStatus.BAD_REQUEST)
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
            sync_cursor = bool(body.get("syncReplyCursor"))
            if sync_cursor:
                hub.sync_turn_cursor(transcript_path=transcript_path)
            if source == "hook:PreInvocation":
                hub.mark_turn_activity(new_turn=sync_cursor, bump_baseline=not sync_cursor)
            elif source == "hook:PostToolUse":
                hub.mark_turn_activity(new_turn=False, bump_baseline=True)
            elif source in ("hook:Stop", "hook:SessionStart"):
                hub.mark_turn_ended()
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
                            fb = str(body.get("fallbackState") or "").strip().lower()
                            if not fb or fb not in VALID_STATES:
                                self._send_json({"ok": True, **hub.snapshot()})
                                return
                            if fb == "working":
                                cur = hub.snapshot()
                                if cur.get("state") == "waiting" or (
                                    cur.get("state") == "error"
                                    and cur.get("source") == "hook:PostToolUse"
                                    and (time.time() - float(cur.get("updatedAt") or 0.0)) < 2.5
                                ):
                                    self._send_json({"ok": True, **cur})
                                    return
                            state = fb

                    if source == "hook:PreInvocation":
                        cur = hub.snapshot()
                        if (
                            cur.get("state") == "error"
                            and cur.get("source") == "hook:PostToolUse"
                            and (time.time() - float(cur.get("updatedAt") or 0.0)) < 2.2
                        ):
                            self._send_json({"ok": True, **cur})
                            return

                    payload = hub.set_state(
                        state,
                        source=source,
                        detail=detail,
                        camera=camera,
                        ttl=_sanitize_duration(ttl) if ttl is not None else None,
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
            self._send_cors_headers()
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
    parser.add_argument(
        "--watch-uia",
        action="store_true",
        help="Opt-in: enable scoped Windows UI Automation PowerShell worker (adds ~40-80 MB RAM in dev fallback)",
    )
    parser.add_argument(
        "--no-watch-uia",
        action="store_true",
        help="(Default) Disable scoped Windows UI Automation response-streaming detection",
    )
    args = parser.parse_args()

    hub = StateHub()
    watcher = None
    if not args.no_watch_logs:
        watcher = TranscriptWatcher(hub)
        watcher.start()
        print(f"[bridge] Passive transcript watcher enabled ({watcher.brain_root})")

    uia_watcher = None
    if os.name == "nt" and args.watch_uia and not args.no_watch_uia:
        uia_watcher = UiaStreamWatcher(hub)
        uia_watcher.start()
        print("[bridge] Scoped Windows UIA stream watcher enabled (opt-in, active-turn only)")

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
        if uia_watcher:
            uia_watcher.stop()
        if watcher:
            watcher.stop()
        server.server_close()


if __name__ == "__main__":
    main()
