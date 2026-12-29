# Agent State Bridge Architecture (Antigravity & Codex)

This document explains how Agent Companion tracks live agent states across **Antigravity** and **OpenAI Codex (Desktop App & CLI)**, how state transitions and speech bubbles are synchronized, and how conflicts are resolved when both agents run side by side.

---

## 1. Shared 9-State Model

All integrations map into a single local `StateHub` (`src-tauri/src/bridge.rs`, HTTP/SSE on `http://127.0.0.1:8765`, Tauri IPC event `agy:state`) with 9 canonical states:

| State | Category | Trigger / Meaning |
|---|---|---|
| `idle` | Passive | Ready, session started, canceled, or post-turn rest |
| `drowsy` | Passive | Automatic client-side inactivity transition after 5 min (`300s`) |
| `sleeping` | Passive | Automatic client-side inactivity transition after 10 min (`600s`) |
| `thinking` | Active | User submitted a prompt, model reasoning, or analyzing completed tool outputs |
| `working` | Active | Tool execution in progress (file read/edit, shell command, web search, subagent) |
| `waiting` | Active | Waiting for user approval, permission grant, or multiple-choice confirmation |
| `responding` | Active | Streaming or displaying intermediate commentary / final assistant reply bubbles |
| `done` | Passive | Brief celebratory completion state (`3.8s`) before returning to `idle` |
| `error` | Active | Tool execution error (`2.5s -> thinking`) or turn failure (`6.0s -> idle`) |

---

## 2. High-Level Pipeline

```mermaid
flowchart LR
    subgraph AGY["Antigravity"]
        A1["Global Hook (~/.gemini/config/hooks.json)\nagent-companion.exe --hook"]
        A2["Transcript Watcher\n~/.gemini/antigravity/brain/*/transcript.jsonl"]
        A3["Scoped Windows UIA\n(active AGY turns only)"]
    end

    subgraph CDX["OpenAI Codex (Desktop App & CLI)"]
        C1["Global Hook (~/.codex/hooks.json)\nagent-companion.exe --hook-codex"]
        C2["Rollout Watcher\n~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl"]
    end

    subgraph HUB["StateHub (src-tauri/src/bridge.rs)"]
        ARB["Last-Active-Wins Arbitration\n+ Reply / Bubble Deduplication"]
        IPC["Tauri Event (agy:state) + Local SSE (/api/events)"]
    end

    A1 -->|"POST /api/state"| ARB
    A2 --> ARB
    A3 --> ARB
    C1 -->|"POST /api/state"| ARB
    C2 --> ARB
    ARB --> IPC
```

Both agents use a **two-layer design** (event hooks + passive JSONL log watching):

- **Hooks** provide zero-latency lifecycle notifications (`UserPromptSubmit`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `Stop`, etc.) and fail open in `<5ms` if the widget is not running.
- **Passive JSONL Watchers** run inside a single tiered `spawn_blocking` background loop (fast `350ms` polling during active turns, `1000ms` idle, `2000ms` resting, full directory discovery every `2.5s` active/idle or `10s` resting) using open-handle live byte offsets (`File::open` handle metadata, immune to Windows NTFS cached `mtime`) and chronological incremental delta parsing, so states and speech bubbles stay fast and accurate even when hooks are disabled or an app build skips a specific hook event.

---

## 3. Antigravity State Transitions

### 3.1 Global Hook (`~/.gemini/config/hooks.json`)
Installed via **HUD (`⚙` / `H`) > Agent Sync & System > Antigravity Global Hook** (or `agent-companion.exe --install-hook`), invoking `agent-companion.exe --hook`:

| Hook Event | State / Sequence | Notes |
|---|---|---|
| `SessionStart` | `idle` | Clears turn tracking |
| `PreInvocation` | `thinking` (`ttl: 300s`) | Starts a new turn and syncs reply cursor on `invocationNum == 0` or when previous turn was inactive; preserves recent `PostToolUse` error flash (`<2.2s`) |
| `PostToolUse` | `error` (`2.5s -> thinking`) / `thinking` / `working` | `ask_question` & `request_review` return to `thinking`; `update_focus`/`update_steps` are ignored; other tools emit `working` + localized tool bubble (guarded against clobbering `waiting`/`responding`/`done` or a just-emitted watcher `AllToolsDone` `thinking`) |
| `PostInvocation` | `responding` (`onlyIfNewReply: true`) | Never clobbers `thinking`/`waiting`/`error` when no new visible reply exists |
| `Stop` | `error` / `idle` / `responding -> done (3.8s) -> idle` | Emits `{"decision": "stop"}` on stdout so Antigravity completes cleanly |

`PreToolUse` is intentionally not registered for Antigravity so the status widget can never interfere with native tool permission prompts.

### 3.2 Transcript Watcher (`transcript.jsonl`) & Windows UIA
- **`~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl`**:
  - **Open-Handle Byte-Offset Tailing & Canonicalization:** Like the Codex watcher, Antigravity's watcher tracks live byte offsets via `File::open` handle metadata (`read_appended_if_grown`, immune to Windows NTFS cached `mtime`), seeds open-handle byte lengths across all existing transcripts at startup so cached NTFS `meta.len()` never replays historical turns, seeds the top 6 newest conversations into `hot_paths`, scans for new conversations every `2.5s` (`10s` while resting), accepts pending Turn-0 `transcriptPath` hints before the file is created on disk, and canonicalizes `transcript_full.jsonl` hook hints to sibling compact `transcript.jsonl` so a conversation is never dual-watched or truncated by large untruncated tool outputs.
  - **Chronological Incremental Delta Parsing (`parse_agy_delta_chunk`):** Tracks per-file `pending_tools` across poll ticks (skipping `CANCELED` planner steps, halting hook reply lookups at `USER_INPUT`, and ignoring stale `turn_start_reply_key` matches in `on_watcher_final_reply` so new prompts never jump to `done` or replay the previous response):
    - `USER_INPUT` / `SYSTEM_MESSAGE` -> `thinking`
    - `PLANNER_RESPONSE` with `tool_calls`:
      - Pending tools -> `waiting` (for `ask_question` / `request_review`, extracting question text) or optional brief `responding` summary -> `working`
      - `GENERIC` / `TOOL_RESULT` with `status: "RUNNING"` keeps `working` active; `status: "ERROR"` / `"FAILED"` emits `error` (`2.5s -> thinking`) and decrements `pending_tools`; `status: "DONE"` / `"CANCELED"` decrements `pending_tools` and emits `thinking` (`AllToolsDone`) once all tool calls in the batch finish
    - Text-only `PLANNER_RESPONSE` -> `responding -> done -> idle` (`on_watcher_final_reply`)
- **Scoped Windows UIA (`src-tauri/src/uia_watcher.rs`)**:
  - Sleeps on a `WakeSignal` Condvar at `0%` CPU whenever no Antigravity turn is active (and is **never** woken by Codex activity).
  - Supports both **English** and **Korean** localized Antigravity desktop UIs (`You said` / `사용자가 말함`, `Agent working` / `에이전트 작업 중`, `Agent said` / `에이전트가 말함`, EN/KO composer footers, action bars, and permission/choice buttons).
  - Captures live streaming text (`responding`) and approval/choice prompts (`waiting`), deduplicating sentence heads (`announced_heads`) against hooks and transcript polling, structurally anchoring past expanded tool/thought/output blocks (`Ran ...`, `Hide output`, expanded `Thought for ...`, terminal output lines), and snapshotting per-conversation completed turns before `Agent working` renders.

---

## 4. OpenAI Codex State Transitions (Desktop App & CLI)

### 4.1 Global Hook (`~/.codex/hooks.json`)
Installed via **HUD (`⚙` / `H`) > Agent Sync & System > Codex Global Hook** (or `agent-companion.exe --install-codex-hook`), merging non-destructively into `~/.codex/hooks.json` (respecting `CODEX_HOME`, backing up to `hooks.json.bak`, preserving any existing user hooks).

Key safety choices:
- Codex enables `[features].hooks = true` by default and already uses `config.toml`'s `notify` for its own runtime, so Agent Companion **never modifies `config.toml`**.
- Every registered Codex hook uses `"async": true`, omits regex `matcher` (matches all events), sets `command` + `commandWindows`, uses `timeout: 2` for `Interrupt` / `SessionEnd` (within Codex's 1-3s ceiling), and exits `0` with `{}` so it can never block or delay Codex execution or permissions.

| Codex Hook Event | Source Tag | State / Sequence | Notes |
|---|---|---|---|
| `SessionStart` | `codex:hook:SessionStart` | `idle` | Records transcript path hint if present |
| `UserPromptSubmit` | `codex:hook:UserPromptSubmit` | `thinking` (`ttl: 300s`) | Syncs reply cursor, marks Codex turn active |
| `PermissionRequest` | `codex:hook:PermissionRequest` | `waiting` (`ttl: 300s`) | Dedicated approval-waiting state + bubble |
| `PreToolUse` | `codex:hook:PreToolUse` | `waiting` or `working` | `request_user_input_async` / `message_user` / `request_permissions` -> `waiting`; inspects `exec` input to recognize `web__run`, `apply_patch`, `view_image`, `exec_command` |
| `PostToolUse` | `codex:hook:PostToolUse` | `error` (`2.5s -> thinking`) or `thinking` | Detects `error`, `tool_response.isError`, or non-zero `exit_code` |
| `Stop` | `codex:hook:Stop` | `error` / `idle` / `responding -> done (3.8s) -> idle` | Uses `last_assistant_message` or rollout tail for speech bubbles |
| `Interrupt` | `codex:hook:Interrupt` | `idle` | Ends active Codex turn |
| `SessionEnd` | `codex:hook:SessionEnd` | `idle` | Ends active Codex turn |

### 4.2 Rollout Session Watcher (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
Codex Desktop App and CLI continuously append structured JSONL records under `~/.codex/sessions/` (or `$CODEX_HOME/sessions/`). Even without hooks enabled, the tiered watcher tails active `rollout-*.jsonl` files incrementally by live byte offset (`File::open` handle metadata, so flushed appends are detected immediately on Windows NTFS even while Codex keeps the write handle open and cached `mtime` stays frozen at thread creation time).

To stay immune to frozen NTFS `mtime` on long-lived threads, rollout files are sorted newest-first by timestamped filename (`rollout-YYYY-MM-DDTHH-MM-SS-...`): the top 6 newest threads are always seeded into `hot_paths` on startup (polled every `350ms` active / `1000ms` idle), and a `2.5s` scan checks live byte length across the top 30 newest threads (`10s` while resting):

| Rollout Record (`type` / `payload.type`) | Companion State | Behavior |
|---|---|---|
| `event_msg` -> `task_started` / `user_message` / `item_completed` (`UserMessage`) | `thinking` | Marks Codex turn active (fast `350ms` poll) |
| `event_msg` -> `item_completed` (`AgentMessage`, `phase: "commentary"`) | `responding` (1.4-2.0s) -> `working` | Shows intermediate progress commentary in a speech bubble, then transitions to `working` |
| `response_item` -> `custom_tool_call` / `function_call` (no matching output yet) | `waiting` or `working` | `request_user_input_async` / `message_user` / `request_permissions` -> `waiting` (extracting question title); other tools -> `working` + localized tool bubble |
| `event_msg` -> `item_completed` (`CommandExecution` / `Extension` / `FileChange` / `McpToolCall`) | `error` (`2.5s -> thinking`) or `thinking` | Non-zero `exit_code` or `status: "failed"` -> `error`; otherwise -> `thinking` |
| `event_msg` -> `item_completed` (`Reasoning`) / `response_item` (`reasoning`) | `thinking` | Keeps `thinking` active during reasoning |
| `event_msg` -> `item_completed` (`AgentMessage`, `phase: "final_answer"`) or `task_complete` (`last_agent_message`) | `responding -> done (3.8s) -> idle` | Deduplicated against `codex:hook:Stop` via `announced_heads` and active finishing checks |
| `event_msg` -> `turn_aborted` / `task_aborted` / `error` | `idle` or `error` (`6.0s -> idle`) | Distinguishes user cancel/interrupt from turn error |

---

## 5. Multi-Agent Arbitration (Last-Active-Wins)

When Antigravity and Codex are both open at the same time, `StateHub` classifies every update by `source` into `AgentKind::Antigravity`, `AgentKind::Codex`, or `AgentKind::Manual` (direct API / HUD / auto-decay):

1. **Active Takeover:** Any active state (`thinking`, `working`, `waiting`, `responding`, `error`) from either agent immediately claims ownership (`active_agent`) and refreshes `active_agent_updated_at`.
2. **Active-Agent Protection:** While Agent A owns an active state (within a `180s` freshness window), passive events (`idle`, `done`, `SessionStart`, `SessionEnd`, `Interrupt`) from Agent B are ignored so a quiet or newly opened window in one tool never erases live work in the other.
3. **Clean Release:** When the owning agent transitions to `idle` (or finishes `done -> idle`), ownership clears (`active_agent = None`) while `last_agent` is preserved in the `activeAgent` snapshot field (`"antigravity"` | `"codex"`) so the compact `Agy | Codex` badge in the `Agent Sync & System` HUD page always shows which agent is currently active. Manual HTTP API calls and auto-decay timers are never blocked.
4. **Zero Cross-Wake Overhead:** Codex hooks and rollout updates only set `codex_turn_active_until` for the JSONL watcher and never wake Antigravity's Windows UIA thread.

---

## 6. Security & Path Boundaries

- **Local Origins Only:** `http://127.0.0.1:8765` accepts only `127.0.0.1`, `localhost`, and `tauri.localhost` origins (foreign `Origin` headers receive HTTP `403`).
- **Canonicalized Transcript Roots:** Any `transcriptPath` supplied via HTTP or hooks is canonicalized (`fs::canonicalize`) and accepted **only** if it resides strictly under `~/.gemini/antigravity/brain/` or `~/.codex/sessions/` (or `$CODEX_HOME/sessions/`).
- **Fail-Open Hook CLIs:** Both `--hook` and `--hook-codex` connect with a `350ms` localhost timeout and always exit `0` without launching WebView2 or blocking the host agent.
