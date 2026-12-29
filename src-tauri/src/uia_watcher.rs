//! Scoped, lightweight Windows UI Automation (UIA) response-streaming watcher.
//!
//! Why: Antigravity's lifecycle hooks (`PreInvocation`, `PostToolUse`, `PostInvocation`, `Stop`)
//! and `transcript.jsonl` only emit complete steps after streaming finishes. Meanwhile, the
//! Antigravity desktop window (Electron/Chromium) exposes the live chat text through the
//! OS-standard read-only `IUIAutomationTextPattern::DocumentRange` (~2-11 ms per read).
//!
//! Safety & Performance Guarantees:
//! - Strictly read-only Windows UI Automation API (zero injection, zero network interception).
//! - Dormant (0 UIA calls, 0% CPU) whenever no Antigravity turn is active (`idle` / `done` / `error`).
//! - Skips minimized / hidden windows and throttles polling to ~400 ms during an active turn.
//! - Caches the target HWND + `IUIAutomationTextPattern` so repeated reads avoid DOM tree walks.

use crate::bridge::{extract_reply_sentences, StateHub};
use regex::Regex;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitingKind {
    Permission,
    Choice,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAgentTurn {
    pub prompt_sig: String,
    pub is_agent_said: bool,
    pub waiting_kind: Option<WaitingKind>,
    pub composer_has_draft: bool,
    pub clean_text: String,
}

struct ParserRegexes {
    elapsed_timer: Regex,
    worked_or_thought: Regex,
    steps_ratio: Regex,
    files_changed: Regex,
    diff_count: Regex,
    time_ago: Regex,
    term_punct: Regex,
    running_focus: Regex,
    tool_activity: Regex,
    tool_activity_unconditional: Regex,
    tool_activity_strict: Regex,
    terminal_output_line: Regex,
    ui_tooltip: Regex,
    line_ref: Regex,
}

fn parser_regexes() -> &'static ParserRegexes {
    static RE: OnceLock<ParserRegexes> = OnceLock::new();
    RE.get_or_init(|| ParserRegexes {
        elapsed_timer: Regex::new(r"^(?:<[ \t]*)?([0-9]+h[ \t]*)?([0-9]+m[ \t]*)?[0-9]+s$|^(?:<[ \t]*)?([0-9]+시간[ \t]*)?([0-9]+분[ \t]*)?[0-9]+초$").unwrap(),
        worked_or_thought: Regex::new(
            r"^(?:(Worked|Thought) for (?:<[ \t]*)?([0-9]+h[ \t]*)?([0-9]+m[ \t]*)?[0-9]+[smh]?|(?:<[ \t]*)?(?:([0-9]+(?:h|시간)[ \t]*)?([0-9]+(?:m|분)[ \t]*)?[0-9]+(?:[smh]|초|분|시간)?)[ \t]*동안[ \t]*(?:작업|생각)함)([ \t]*[>›▾⌄▸▼▶^v])?$"
        ).unwrap(),
        steps_ratio: Regex::new(r"^[0-9]+/[0-9]+[ \t]+(?:steps?|단계|스텝)$|^[0-9]+개[ \t]*중[ \t]*[0-9]+번째[ \t]*턴$").unwrap(),
        files_changed: Regex::new(r"^[0-9]+[ \t]+files?[ \t]+changed$|^[0-9]+개[ \t]*파일[ \t]*변경됨?$").unwrap(),
        diff_count: Regex::new(r"^[+-][0-9]+$").unwrap(),
        time_ago: Regex::new(r"(?i-u)^(?:[0-9]+[smhdw][ \t]+ago|just now|[0-9]+(?:초|분|시간|일|주)[ \t]*전|방금[ \t]*전)$").unwrap(),
        term_punct: Regex::new(r"[.!?。！？]$").unwrap(),
        running_focus: Regex::new(
            r"(?-u:^(Preparing|Generating|Analyzing|Reading|Editing|Writing|Searching|Listing|Checking|Inspecting|Building|Testing|Verifying|Compiling|Loading|Saving|Updating|Running|Thinking|Planning|Working)\b)"
        ).unwrap(),
        tool_activity: Regex::new(
            r"(?-u:^(Analyzed|Read|Viewed|Edited|Modified|Updated|Created|Wrote|Deleted|Removed|Ran|Executed|Searched|Listed|Inspected|Checked|Found|Opened|Fetched|Relocated|Background command|Command exited|Command output|Log output|Exit code|Ran command|Ran background command)\b)"
        ).unwrap(),
        tool_activity_unconditional: Regex::new(
            r"(?-u:^(?:Ran(?:[ \t]+(?:command|background[ \t]+command))?|Background[ \t]+command|Command[ \t]+(?:exited|output)|Log[ \t]+output|Exit[ \t]+code|Task[ \t]+(?:id|logs|Description)|Duration:)\b)"
        ).unwrap(),
        tool_activity_strict: Regex::new(
            r"(?-u:^(?:Analyzed|Viewed|Edited|Modified|Searched|Listed|Inspected|Fetched|Relocated|Executed|Wrote|Deleted|Removed)\b)"
        ).unwrap(),
        terminal_output_line: Regex::new(
            r"^(?:PS[ \t]+[A-Za-z]:\\|[A-Za-z0-9_.\-/\\]+:[0-9]+:|---[ \t]|\+\+\+[ \t]|@@[ \t]|test[ \t]+[^ \t\r\n]+|test[ \t]+result:|Compiling[ \t]+|Finished[ \t]+|Running[ \t]+unittests|warning:|error\[E[0-9]+\]|\[dev_ops\]|\[stage\]|\[QA[ \t]|\|[-: \t|]+\|$|[-=]{6,}$)"
        ).unwrap(),
        ui_tooltip: Regex::new(
            r"(?i-u)^(Select model|Switch model|Current model|Model:|Add Context|Conversation mode|Planning mode|Fast mode|Ask anything|Type a message|Queue message|Send message|모델 선택|에이전트 권한|컨텍스트 창|대화:|무엇이든 물어보세요|메시지 입력|음성 메모|음성 모드|코드 블록 @멘션|변경[ \t]*사항[ \t]*검토|변경된[ \t]*파일)"
        ).unwrap(),
        line_ref: Regex::new(r"(?-u:#L[0-9]+|L#[0-9]+|\bL[0-9]+-L?[0-9]+)").unwrap(),
    })
}

fn is_expanded_tool_boundary(line: &str) -> bool {
    let clean = strip_leading_chrome_prefix(line.trim());
    if clean.is_empty() {
        return false;
    }
    if matches!(
        clean,
        "Show output" | "Hide output" | "출력 표시" | "출력 숨기기" | "Command output:" | "Log output:"
    ) {
        return true;
    }
    let re = parser_regexes();
    let char_len = clean.chars().count();
    re.steps_ratio.is_match(clean)
        || (char_len < 400 && re.tool_activity_unconditional.is_match(clean))
        || (char_len < 400 && !has_hangul(clean) && re.tool_activity_strict.is_match(clean))
}

fn is_expanded_thought_header(line: &str) -> bool {
    let clean = strip_leading_chrome_prefix(line.trim());
    let is_thought = clean.starts_with("Thought for ") || clean.contains("동안 생각함");
    let has_expanded_chevron = clean.ends_with('▾') || clean.ends_with('⌄') || clean.ends_with('▼');
    is_thought && has_expanded_chevron
}

fn strip_leading_chrome_prefix(s: &str) -> &str {
    s.trim_start_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '•' | '·' | '▪' | '▸' | '▹' | '►' | '▼' | '▾' | '⌄' | '›' | '>' | '✓' | '✔' | '✗' | '✕' | '●' | '○' | '◆' | '◇' | '-' | '\u{200B}' | '\u{FEFF}'
            )
    })
}

fn is_bare_tool_verb(s: &str) -> bool {
    matches!(
        strip_leading_chrome_prefix(s).trim(),
        "Ran"
            | "Running"
            | "Analyzed"
            | "Read"
            | "Viewed"
            | "Edited"
            | "Modified"
            | "Updated"
            | "Created"
            | "Wrote"
            | "Deleted"
            | "Removed"
            | "Executed"
            | "Searched"
            | "Listed"
            | "Inspected"
            | "Checked"
            | "Found"
            | "Opened"
            | "Fetched"
            | "Relocated"
    )
}

fn has_hangul(s: &str) -> bool {
    s.chars().any(|c| ('\u{AC00}'..='\u{D7A3}').contains(&c) || ('\u{3131}'..='\u{318E}').contains(&c))
}

fn is_user_turn_marker(s: &str) -> bool {
    matches!(s, "You said" | "사용자가 말함")
}

fn is_agent_working_marker(s: &str) -> bool {
    matches!(s, "Agent working" | "에이전트 작업 중")
}

fn is_agent_said_marker(s: &str) -> bool {
    matches!(s, "Agent said" | "에이전트가 말함")
}

fn is_agent_turn_marker(s: &str) -> bool {
    is_agent_working_marker(s) || is_agent_said_marker(s)
}

fn find_last_user_marker_byte_pos(doc_text: &str) -> Option<usize> {
    let en = doc_text.rfind("You said");
    let ko = doc_text.rfind("사용자가 말함");
    match (en, ko) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn is_step_status_line(s: &str) -> bool {
    matches!(
        s,
        "Done"
            | "In progress"
            | "Not started"
            | "Skipped"
            | "Failed"
            | "Pending"
            | "완료"
            | "진행 중"
            | "시작되지 않음"
            | "건너뜀"
            | "실패"
            | "대기 중"
    )
}

fn is_chrome_noise_line(s: &str) -> bool {
    if matches!(
        s,
        "Agent working"
            | "Agent said"
            | "Working"
            | "Thinking"
            | "Thinking..."
            | "Action required"
            | "Scroll to Top"
            | "Scroll to Bottom"
            | "Review"
            | "Copy"
            | "Fork Conversation"
            | "Good response"
            | "Bad response"
            | "Undo to this point"
            | "Show more"
            | "Show less"
            | "Show output"
            | "Hide output"
            | "Always run"
            | "Expand"
            | "Collapse"
            | "Accept"
            | "Reject"
            | "Allow"
            | "Allow Once"
            | "Allow for this conversation"
            | "Always Allow"
            | "Approve"
            | "Deny"
            | "Ask"
            | "Proceed"
            | "Submit"
            | "Skip"
            | "Other"
            | "Select an option"
            | "Needs approval"
            | "Waiting for approval"
            | "Waiting for input"
            | "Cancel"
            | "Cancel (Ctrl+D)"
            | "Just now"
            | "just now"
            | "Message input"
            | "Add Context"
            | "Send"
            | "Planning"
            | "Fast"
            | "Conversation mode"
            | "Attach"
            | "Model"
            | "Review Changes"
            | "Files With Changes"
            | "Accept all"
            | "Reject all"
            | "View"
            | "Open"
            // Korean localized Antigravity UI chrome
            | "에이전트 작업 중"
            | "에이전트가 말함"
            | "작업 중"
            | "생각 중"
            | "생각 중..."
            | "조치 필요"
            | "작업 필요"
            | "맨 위로 스크롤"
            | "맨 아래로 스크롤"
            | "검토"
            | "복사"
            | "코드 복사"
            | "대화 분기"
            | "대답이 마음에 들어요"
            | "대답이 마음에 들지 않아요"
            | "이 시점까지 실행취소"
            | "더 보기"
            | "간략히 보기"
            | "출력 표시"
            | "출력 숨기기"
            | "항상 실행"
            | "펼치기"
            | "접기"
            | "수락"
            | "거부"
            | "거절"
            | "허용"
            | "허용 안 함"
            | "한 번 허용"
            | "한 번만 허용"
            | "이 대화에서 허용"
            | "이 대화에 대해 허용"
            | "항상 허용"
            | "승인"
            | "진행"
            | "제출"
            | "건너뛰기"
            | "기타"
            | "옵션 선택"
            | "승인 필요"
            | "승인 대기 중"
            | "권한 필요"
            | "권한 요청"
            | "입력 대기 중"
            | "사용자 입력 대기 중"
            | "응답 대기 중"
            | "취소"
            | "취소(Ctrl+D)"
            | "방금 전"
            | "메시지 입력란"
            | "컨텍스트 추가"
            | "전송"
            | "보내기"
            | "대화 모드"
            | "표 확장"
            | "표 옵션"
            | "더 이상 이전 메시지 없음"
            | "대화 로그"
            | "개요 패널 전환"
            | "모두 수락"
            | "모두 거부"
            | "보기"
            | "열기"
    ) {
        return true;
    }
    let re = parser_regexes();
    let clean = strip_leading_chrome_prefix(s);
    let char_len = clean.chars().count();
    let is_unconditional_tool_log = char_len < 400 && re.tool_activity_unconditional.is_match(clean);
    let is_strict_tool_log = char_len < 400
        && !has_hangul(clean)
        && re.tool_activity_strict.is_match(clean);
    let is_short_tool_log = char_len < 160
        && !re.term_punct.is_match(clean)
        && (re.tool_activity.is_match(clean) || re.line_ref.is_match(clean) || re.running_focus.is_match(clean));
    let is_waiting_chrome = clean.starts_with("Waiting for user input")
        || clean.starts_with("Other (")
        || (clean.starts_with("Asking ") && (clean.ends_with(" question") || clean.ends_with(" questions")))
        || clean.starts_with("사용자 입력 대기")
        || clean.starts_with("기타 (")
        || clean.starts_with("기타(")
        || clean.starts_with("제출 ")
        || clean.contains("개의 질문");
    re.elapsed_timer.is_match(clean)
        || re.worked_or_thought.is_match(clean)
        || re.steps_ratio.is_match(clean)
        || re.files_changed.is_match(clean)
        || re.diff_count.is_match(clean)
        || re.time_ago.is_match(clean)
        || re.ui_tooltip.is_match(clean)
        || is_waiting_chrome
        || is_unconditional_tool_log
        || is_strict_tool_log
        || is_short_tool_log
}

fn starts_with_inline_continuation(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let first = s.chars().next().unwrap_or(' ');
    if matches!(first, ')' | ']' | '}' | ',' | '.' | ':' | ';' | '!' | '?') {
        return true;
    }
    // Common Korean particles immediately following an inline file-link chip (e.g. `engine.js의 ...`)
    for p in ["에서", "으로", "에는", "에도", "까지", "부터", "처럼", "의", "은", "는", "이", "가", "을", "를", "에", "로", "와", "과", "도", "만"] {
        if s.starts_with(p) {
            return true;
        }
    }
    false
}

/// Merge Antigravity's inline chip lines (`\u{FFFC}` followed by chip label and continuation)
/// back onto their surrounding sentence line.
fn normalize_inline_chips(raw_lines: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(raw_lines.len());
    let mut i = 0;
    while i < raw_lines.len() {
        let cur = raw_lines[i].trim();
        if cur == "\u{FFFC}" {
            // Inline chip: attach next non-empty label onto previous line if it looks like mid-sentence,
            // or if the previous line is a bare tool verb (e.g. `Ran` + chip + `inspect ...`) so the
            // combined tool-activity line is filtered as a unit instead of leaking the summary text.
            if let Some(next_raw) = raw_lines.get(i + 1) {
                let chip = next_raw.replace('\u{FFFC}', "").trim().to_string();
                let next_after = raw_lines
                    .get(i + 2)
                    .map(|s| s.replace('\u{FFFC}', "").trim().to_string())
                    .unwrap_or_default();
                let prev_tool_verb = out.last().map(|p| is_bare_tool_verb(p)).unwrap_or(false);
                if prev_tool_verb && !chip.is_empty() && chip.chars().count() <= 160 {
                    if let Some(last) = out.last_mut() {
                        if !last.ends_with(' ') {
                            last.push(' ');
                        }
                        last.push_str(&chip);
                    }
                    i += 2;
                    continue;
                }
                let prev_open = out
                    .last()
                    .map(|p| {
                        p.ends_with('(')
                            || p.ends_with('[')
                            || p.ends_with(' ')
                            || starts_with_inline_continuation(&next_after)
                    })
                    .unwrap_or(false);
                if prev_open && !chip.is_empty() && chip.chars().count() <= 48 && !is_chrome_noise_line(&chip) {
                    if let Some(last) = out.last_mut() {
                        last.push_str(&chip);
                    }
                    i += 2;
                    if starts_with_inline_continuation(&next_after) {
                        if let Some(last) = out.last_mut() {
                            last.push_str(&next_after);
                        }
                        i += 1;
                    }
                    continue;
                }
            }
            i += 1;
            continue;
        }

        if cur.contains('\u{FFFC}') {
            let owned = cur.replace('\u{FFFC}', "");
            let cleaned = owned.trim();
            if !cleaned.is_empty() {
                out.push(cleaned.to_string());
            }
        } else {
            let cleaned = cur.trim();
            if !cleaned.is_empty() {
                out.push(cleaned.to_string());
            }
        }
        i += 1;
    }
    out
}

/// Parse the raw `DocumentRange.GetText(-1)` dump from Antigravity's chat document
/// and extract the active turn's clean assistant response text.
/// Supports both English and Korean localized Antigravity desktop UIs.
pub fn parse_active_agent_turn(doc_text: &str) -> Option<ParsedAgentTurn> {
    // Fast-path: slice from the final "You said" / "사용자가 말함" boundary when it contains an agent
    // section so long multi-thousand-line chats avoid splitting and scanning full history every poll.
    let effective_doc = if let Some(pos) = find_last_user_marker_byte_pos(doc_text) {
        let line_start = doc_text[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let tail = &doc_text[line_start..];
        if tail.contains("Agent working")
            || tail.contains("Agent said")
            || tail.contains("에이전트 작업 중")
            || tail.contains("에이전트가 말함")
        {
            tail
        } else {
            doc_text
        }
    } else {
        return None;
    };
    let raw_lines: Vec<&str> = effective_doc.lines().collect();

    // 1. Cut off everything from the message composer footer onward.
    // Note: when the user types into the input box, the "Ask anything," / "무엇이든 물어보세요," placeholder
    // disappears and the user's live draft sits right above "Add Context" / "컨텍스트 추가". Detect that
    // state explicitly so live typing never leaks into assistant bubbles.
    let explicit_input_idx = raw_lines.iter().rposition(|ln| {
        let t = ln.trim();
        matches!(t, "Message input" | "메시지 입력란")
            || t.starts_with("Ask anything,")
            || t.starts_with("무엇이든 물어보세요")
            || t.starts_with("Review Changes")
            || t.starts_with("Files With Changes")
            || t.starts_with("변경사항 검토")
            || t.starts_with("변경 사항 검토")
            || t.starts_with("변경된 파일")
    });
    let add_context_idx = raw_lines.iter().rposition(|ln| {
        let t = ln.trim();
        matches!(t, "Add Context" | "Conversation mode" | "컨텍스트 추가" | "대화 모드")
    });
    let (end_idx, mut composer_has_draft) = match (explicit_input_idx, add_context_idx) {
        (Some(inp), Some(add)) if inp <= add => (inp, false),
        (Some(_), Some(add)) => (add, true),
        (Some(inp), None) => (inp, false),
        (None, Some(add)) => (add, true),
        (None, None) => (raw_lines.len(), false),
    };
    let chat_lines = &raw_lines[..end_idx];

    // 2. Locate the most recent user prompt boundary ("You said" / "사용자가 말함")
    let you_idx = chat_lines.iter().rposition(|ln| is_user_turn_marker(ln.trim()))?;
    let turn_slice = &chat_lines[you_idx + 1..];

    // 3. Locate the agent section header ("Agent working" / "에이전트 작업 중" or "Agent said" / "에이전트가 말함")
    let agent_rel = turn_slice.iter().rposition(|ln| is_agent_turn_marker(ln.trim()))?;
    let is_agent_said = is_agent_said_marker(turn_slice[agent_rel].trim());

    // Build a compact signature for the user prompt so we know when a new turn began
    let prompt_sig: String = turn_slice[..agent_rel]
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !is_chrome_noise_line(s))
        .take(2)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect();

    let agent_raw_full = &turn_slice[agent_rel + 1..];

    // If the turn contains one or more completed `Worked for ...` / `Thought for ...` / `... 동안 작업함`
    // blocks, anchor AFTER the latest block header so earlier mid-turn progress messages are never
    // mixed into the final response bubbles.
    let re = parser_regexes();
    let latest_work_idx = agent_raw_full
        .iter()
        .rposition(|ln| re.worked_or_thought.is_match(strip_leading_chrome_prefix(ln.trim())));
    let expanded_thought_anchor = latest_work_idx
        .map(|idx| is_expanded_thought_header(agent_raw_full[idx]))
        .unwrap_or(false);
    let agent_raw = match latest_work_idx {
        Some(idx) => &agent_raw_full[idx + 1..],
        None => agent_raw_full,
    };

    // For a completed `Agent said` / `에이전트가 말함` turn, everything from the trailing message action bar
    // onward is composer/footer UI (including any user draft text typed above `Add Context`), never assistant speech.
    let agent_raw = if is_agent_said {
        if let Some(fb_idx) = agent_raw.iter().rposition(|ln| {
            matches!(
                ln.trim(),
                "Good response"
                    | "Bad response"
                    | "Fork Conversation"
                    | "대답이 마음에 들어요"
                    | "대답이 마음에 들지 않아요"
                    | "대화 분기"
            )
        }) {
            composer_has_draft = false;
            &agent_raw[..fb_idx]
        } else {
            agent_raw
        }
    } else {
        agent_raw
    };

    // Detect active permission-approval or multiple-choice prompts waiting for user input (EN + KO)
    let mut waiting_kind: Option<WaitingKind> = None;
    if !is_agent_said {
        let mut has_allow = false;
        let mut has_deny = false;
        let mut has_submit = false;
        let mut has_choice_aux = false;
        let mut explicit_perm = false;
        let mut explicit_choice = false;
        for raw_ln in agent_raw {
            let t = raw_ln.trim();
            match t {
                "Allow" | "Always Allow" | "Allow Once" | "Allow for this conversation"
                | "Approve" | "Accept" | "Proceed"
                | "허용" | "항상 허용" | "한 번 허용" | "한 번만 허용"
                | "이 대화에서 허용" | "이 대화에 대해 허용" | "승인" | "수락" | "진행" => {
                    has_allow = true;
                }
                "Deny" | "Reject" | "거부" | "거절" | "허용 안 함" => has_deny = true,
                "Action required" | "Needs approval" | "Waiting for approval"
                | "조치 필요" | "작업 필요" | "승인 필요" | "승인 대기 중" | "권한 필요" | "권한 요청" => {
                    explicit_perm = true;
                }
                "Submit" | "제출" => has_submit = true,
                "Skip" | "Other" | "Select an option" | "건너뛰기" | "기타" | "옵션 선택" => {
                    has_choice_aux = true;
                }
                "Waiting for input" | "Waiting for your response"
                | "입력 대기 중" | "사용자 입력 대기 중" | "응답 대기 중" => {
                    explicit_choice = true;
                }
                _ => {
                    if t.starts_with("Waiting for user input")
                        || t.starts_with("Waiting for input")
                        || t.starts_with("사용자 입력 대기")
                        || (t.starts_with("Asking ")
                            && (t.ends_with(" question") || t.ends_with(" questions")))
                        || t.contains("개의 질문")
                    {
                        explicit_choice = true;
                    } else if t.starts_with("Submit ") || t.starts_with("제출 ") {
                        has_submit = true;
                    } else if t.starts_with("Other (")
                        || t.starts_with("기타 (")
                        || t.starts_with("기타(")
                    {
                        has_choice_aux = true;
                    }
                }
            }
        }
        // Also check Antigravity's sidebar status badge below `Message input` for active "Action required"
        let has_sidebar_action_req = raw_lines[end_idx..]
            .iter()
            .any(|ln| matches!(ln.trim(), "Action required" | "조치 필요" | "작업 필요"));

        if explicit_choice || (has_submit && has_choice_aux) {
            waiting_kind = Some(WaitingKind::Choice);
        } else if explicit_perm || (has_allow && has_deny) || has_sidebar_action_req {
            waiting_kind = Some(WaitingKind::Permission);
        }
    }

    let merged_all = normalize_inline_chips(agent_raw);

    // When a `Worked for ...` / `Thought for ...` section is expanded, anchor past its last
    // tool-step marker (`Ran ...`, `Edited ...`, `Show output`, `Hide output`, etc.) so any
    // expanded internal thinking paragraphs above the tool steps are discarded structurally.
    let mut in_command_output = false;
    let merged: &[String] = if latest_work_idx.is_some() && waiting_kind.is_none() {
        if let Some(last_tool_idx) = merged_all.iter().rposition(|ln| is_expanded_tool_boundary(ln)) {
            let marker = strip_leading_chrome_prefix(merged_all[last_tool_idx].trim());
            if matches!(marker, "Hide output" | "출력 숨기기" | "Command output:" | "Log output:") {
                in_command_output = true;
            }
            &merged_all[last_tool_idx + 1..]
        } else if !is_agent_said && expanded_thought_anchor {
            // Active `Agent working` turn with an explicitly expanded `Thought for Xs ▾` block
            // and no tool/reply boundary yet: suppress internal reasoning prose.
            &[]
        } else {
            &merged_all
        }
    } else {
        &merged_all
    };

    let mut body_lines: Vec<String> = Vec::new();
    let mut i = 0;
    while i < merged.len() {
        let line = merged[i].trim();
        if line.is_empty() || is_step_status_line(line) {
            i += 1;
            continue;
        }
        // If a bare tool verb (`Ran`, `Edited`, `Analyzed`, ...) was split onto its own line before
        // the summary line (e.g. `Ran` / `inspect error-banner and hud-hidden CSS`), drop the pair.
        if is_bare_tool_verb(line) {
            if let Some(next) = merged.get(i + 1) {
                let nt = next.trim();
                if !nt.is_empty() && nt.chars().count() < 180 {
                    i += 2;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        if is_chrome_noise_line(line) {
            if matches!(
                strip_leading_chrome_prefix(line),
                "Hide output" | "출력 숨기기" | "Command output:" | "Log output:"
            ) {
                in_command_output = true;
            }
            i += 1;
            continue;
        }
        if re.terminal_output_line.is_match(line) {
            i += 1;
            continue;
        }
        if in_command_output {
            if !has_hangul(line) && (line.contains('\\') || line.contains("::") || line.contains("=>") || line.starts_with('>')) {
                i += 1;
                continue;
            }
            in_command_output = false;
        }
        // Skip checklist step titles immediately followed by Done / In progress / Not started / ...
        if let Some(next) = merged.get(i + 1) {
            let nt = next.trim();
            if is_step_status_line(nt) {
                i += 2;
                continue;
            }
            // Skip live focus banner immediately followed by an elapsed timer (e.g. `2m 41s`)
            if re.elapsed_timer.is_match(nt)
                && line.chars().count() < 95
                && !re.term_punct.is_match(line)
            {
                i += 2;
                continue;
            }
        }
        body_lines.push(line.to_string());
        i += 1;
    }

    let clean_text = body_lines.join("\n").trim().to_string();
    Some(ParsedAgentTurn {
        prompt_sig,
        is_agent_said,
        waiting_kind,
        composer_has_draft,
        clean_text,
    })
}

/// Extract only sentences that are ready to display cleanly in a live streaming bubble
/// (either completed with terminal punctuation / paragraph break, or final when `is_complete`).
pub fn extract_streaming_ready_sentences(
    text: &str,
    is_complete: bool,
    max_sentences: usize,
    max_chars: usize,
) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let all = extract_reply_sentences(trimmed, max_sentences, max_chars);
    if all.is_empty() || is_complete {
        return all;
    }
    let re = parser_regexes();
    let mut ready = Vec::new();
    for (idx, sent) in all.iter().enumerate() {
        let has_following = idx + 1 < all.len();
        let looks_complete =
            has_following || re.term_punct.is_match(sent) || sent.ends_with('…') || sent.chars().count() >= 76;
        if looks_complete {
            ready.push(sent.clone());
        }
    }
    ready
}

/// Extract a friendly question bubble when Antigravity pauses for choice or permission.
pub fn extract_waiting_question(text: &str, kind: WaitingKind) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(|l| l.trim())
        .filter(|l| l.chars().count() >= 4)
        .collect();
    // Prefer an explicit question line (ending in ? / ？)
    for line in lines.iter().rev() {
        if line.ends_with('?') || line.ends_with('？') {
            let sents = extract_reply_sentences(line, 1, 90);
            if let Some(first) = sents.into_iter().next() {
                return first;
            }
        }
    }
    if let Some(last) = lines.last() {
        let sents = extract_reply_sentences(last, 1, 76);
        if let Some(first) = sents.into_iter().next() {
            return match kind {
                WaitingKind::Permission => format!("{first} 진행할까요?"),
                WaitingKind::Choice => first,
            };
        }
    }
    match kind {
        WaitingKind::Choice => "어떻게 진행할까요? 선택을 기다리고 있어요!".to_string(),
        WaitingKind::Permission => "이 작업을 진행해도 될까요? 승인해 주세요!".to_string(),
    }
}

/// Compute the newly streamed text delta after a mid-turn baseline snapshot
/// (so tool-step turns with mid-turn text still detect the final response cleanly).
fn extract_delta_after_baseline<'a>(full: &'a str, baseline: &str) -> &'a str {
    if baseline.is_empty() {
        return full;
    }
    if let Some(rest) = full.strip_prefix(baseline) {
        return rest.trim_start();
    }
    // Fallback: match the tail chunk of baseline in case earlier chrome lines shifted slightly
    let tail_anchor: String = baseline
        .chars()
        .rev()
        .take(40)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if !tail_anchor.is_empty() {
        if let Some(pos) = full.rfind(&tail_anchor) {
            return full[pos + tail_anchor.len()..].trim_start();
        }
    }
    full
}

#[cfg(windows)]
mod win_uia {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
        TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId,
        UIA_TextPatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        IsWindow, IsWindowVisible,
    };

    struct ComGuard;
    impl ComGuard {
        fn init() -> Option<Self> {
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                if hr.is_ok() {
                    Some(Self)
                } else {
                    None
                }
            }
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    fn process_exe_name(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; 1024];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, Default::default(), PWSTR(buf.as_mut_ptr()), &mut size);
            let _ = CloseHandle(handle);
            ok.ok()?;
            let full = OsString::from_wide(&buf[..size as usize])
                .to_string_lossy()
                .to_lowercase();
            let base = full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string();
            Some(base)
        }
    }

    fn is_chrome_widget_class(hwnd: HWND) -> bool {
        const EXPECTED: &[u16] = &[
            b'C' as u16, b'h' as u16, b'r' as u16, b'o' as u16, b'm' as u16, b'e' as u16,
            b'_' as u16, b'W' as u16, b'i' as u16, b'd' as u16, b'g' as u16, b'e' as u16,
            b't' as u16, b'W' as u16, b'i' as u16, b'n' as u16, b'_' as u16, b'1' as u16,
        ];
        unsafe {
            let mut buf = [0u16; 32];
            let n = GetClassNameW(hwnd, &mut buf);
            n == EXPECTED.len() as i32 && &buf[..EXPECTED.len()] == EXPECTED
        }
    }

    fn is_antigravity_hwnd(hwnd: HWND) -> bool {
        if hwnd.0.is_null() {
            return false;
        }
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool()
                || !IsWindowVisible(hwnd).as_bool()
                || IsIconic(hwnd).as_bool()
            {
                return false;
            }
            if !is_chrome_widget_class(hwnd) {
                return false;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return false;
            }
            process_exe_name(pid)
                .map(|exe| exe.contains("antigravity"))
                .unwrap_or(false)
        }
    }

    fn find_antigravity_hwnd() -> Option<HWND> {
        unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return BOOL(1);
            }
            if !is_chrome_widget_class(hwnd) {
                return BOOL(1);
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return BOOL(1);
            }
            if let Some(exe) = process_exe_name(pid) {
                if exe.contains("antigravity") {
                    let list = &mut *(lparam.0 as *mut Vec<HWND>);
                    list.push(hwnd);
                }
            }
            BOOL(1)
        }

        let mut candidates: Vec<HWND> = Vec::new();
        unsafe {
            let _ = EnumWindows(
                Some(enum_cb),
                LPARAM(&mut candidates as *mut Vec<HWND> as isize),
            );
        }
        if candidates.is_empty() {
            return None;
        }
        let fg = unsafe { GetForegroundWindow() };
        if let Some(&h) = candidates.iter().find(|&&h| h == fg) {
            return Some(h);
        }
        Some(candidates[0])
    }

    pub struct UiaReader {
        uia: IUIAutomation,
        cached_hwnd: Option<HWND>,
        cached_tp: Option<IUIAutomationTextPattern>,
        last_non_agy_fg: Option<isize>,
        last_resolve_fail: Option<Instant>,
        // MUST stay last so COM interfaces release BEFORE CoUninitialize() runs on Drop
        _com: ComGuard,
    }

    impl UiaReader {
        pub fn new() -> Option<Self> {
            let com = ComGuard::init()?;
            let uia: IUIAutomation =
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()? };
            Some(Self {
                uia,
                cached_hwnd: None,
                cached_tp: None,
                last_non_agy_fg: None,
                last_resolve_fail: None,
                _com: com,
            })
        }

        pub fn clear_cache(&mut self) {
            self.cached_hwnd = None;
            self.cached_tp = None;
            self.last_non_agy_fg = None;
            self.last_resolve_fail = None;
        }

        fn resolve_text_pattern(&mut self, hwnd: HWND) -> Option<IUIAutomationTextPattern> {
            let root = unsafe { self.uia.ElementFromHandle(hwnd).ok()? };
            let cond = unsafe {
                self.uia
                    .CreatePropertyCondition(
                        UIA_ControlTypePropertyId,
                        &VARIANT::from(UIA_DocumentControlTypeId.0),
                    )
                    .ok()?
            };
            let docs = unsafe { root.FindAll(TreeScope_Descendants, &cond).ok()? };
            let len = unsafe { docs.Length().unwrap_or(0) };

            let mut fallback: Option<IUIAutomationTextPattern> = None;
            for idx in 0..len {
                let Ok(doc): Result<IUIAutomationElement, _> = (unsafe { docs.GetElement(idx) }) else {
                    continue;
                };
                let Ok(pat_unk) = (unsafe { doc.GetCurrentPattern(UIA_TextPatternId) }) else {
                    continue;
                };
                let Ok(tp) = pat_unk.cast::<IUIAutomationTextPattern>() else {
                    continue;
                };
                let name = unsafe { doc.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
                // Quick sanity read to skip empty shell Document[0]
                let sample_ok = unsafe {
                    tp.DocumentRange()
                        .and_then(|r| r.GetText(64))
                        .map(|s| !s.to_string().trim().is_empty())
                        .unwrap_or(false)
                };
                if !sample_ok {
                    continue;
                }
                if !name.trim().is_empty() {
                    return Some(tp);
                }
                if fallback.is_none() {
                    fallback = Some(tp);
                }
            }
            fallback
        }

        /// Read the active Antigravity chat document text via cached `IUIAutomationTextPattern`.
        pub fn read_chat_document_text(&mut self) -> Option<String> {
            // Fast-path: reuse cached HWND while still valid, visible, and unminimized,
            // but follow focus immediately if the user switches to a different Antigravity window.
            let fg = unsafe { GetForegroundWindow() };
            let fg_raw = fg.0 as isize;
            let hwnd = if let Some(cached) = self.cached_hwnd {
                let switched_fg = if fg == cached || self.last_non_agy_fg == Some(fg_raw) {
                    false
                } else if is_antigravity_hwnd(fg) {
                    self.last_non_agy_fg = None;
                    true
                } else {
                    self.last_non_agy_fg = Some(fg_raw);
                    false
                };
                if switched_fg {
                    self.cached_hwnd = Some(fg);
                    self.cached_tp = None;
                    fg
                } else {
                    let still_valid = unsafe {
                        IsWindow(Some(cached)).as_bool()
                            && IsWindowVisible(cached).as_bool()
                            && !IsIconic(cached).as_bool()
                    };
                    if still_valid {
                        cached
                    } else {
                        self.cached_hwnd = None;
                        self.cached_tp = None;
                        let found = find_antigravity_hwnd()?;
                        self.cached_hwnd = Some(found);
                        found
                    }
                }
            } else {
                let found = find_antigravity_hwnd()?;
                self.cached_hwnd = Some(found);
                found
            };

            if self.cached_tp.is_none() {
                if let Some(failed_at) = self.last_resolve_fail {
                    if failed_at.elapsed() < Duration::from_millis(1500) {
                        return None;
                    }
                }
                self.cached_tp = self.resolve_text_pattern(hwnd);
                if self.cached_tp.is_none() {
                    self.last_resolve_fail = Some(Instant::now());
                    return None;
                }
                self.last_resolve_fail = None;
            }

            let tp = self.cached_tp.as_ref()?;
            let read_res = unsafe {
                tp.DocumentRange()
                    .and_then(|r| r.GetText(-1))
                    .map(|b| b.to_string())
            };
            match read_res {
                Ok(text) if !text.is_empty() => Some(text),
                _ => {
                    // Retry once with fresh HWND + Document lookup (e.g. after switching window or conversation)
                    if let Some(fresh_hwnd) = find_antigravity_hwnd() {
                        self.cached_hwnd = Some(fresh_hwnd);
                        self.cached_tp = self.resolve_text_pattern(fresh_hwnd);
                    } else {
                        self.cached_hwnd = None;
                        self.cached_tp = None;
                    }
                    let Some(tp2) = self.cached_tp.as_ref() else {
                        self.last_resolve_fail = Some(Instant::now());
                        return None;
                    };
                    let retry_res = unsafe {
                        tp2.DocumentRange()
                            .and_then(|r| r.GetText(-1))
                            .map(|b| b.to_string())
                            .ok()
                            .filter(|s| !s.is_empty())
                    };
                    if retry_res.is_none() {
                        self.cached_tp = None;
                        self.last_resolve_fail = Some(Instant::now());
                    }
                    retry_res
                }
            }
        }
    }
}

/// Detect when Antigravity's DOM is still showing the PREVIOUS completed `Agent said` turn
/// right after the user submitted a new prompt (before Electron renders the new `Agent working` block).
pub fn is_stale_completed_turn(
    parsed: &ParsedAgentTurn,
    last_completed_prompt_sig: &str,
    last_completed_text: &str,
    prev_turn_prompt_sig: &str,
    seen_working_this_turn: bool,
) -> bool {
    if !parsed.is_agent_said {
        return false;
    }
    // PreInvocation activates UIA before the LLM starts generating, so any completed
    // `Agent said` block seen before Electron renders `Agent working` for the new turn
    // is ALWAYS a stale previous turn (including Turn 1 after launch or conversation switches).
    if !seen_working_this_turn {
        return true;
    }
    // Once `Agent working` has rendered for the new turn, allow repeated identical user prompts
    // (e.g. "계속해줘", "ok") as long as the assistant's reply text actually changed.
    let same_prompt = (!last_completed_prompt_sig.is_empty()
        && parsed.prompt_sig == last_completed_prompt_sig)
        || (!prev_turn_prompt_sig.is_empty() && parsed.prompt_sig == prev_turn_prompt_sig);
    let same_text = !last_completed_text.is_empty()
        && (parsed.clean_text == last_completed_text
            || parsed.clean_text.ends_with(last_completed_text));
    if same_text && (same_prompt || parsed.prompt_sig.is_empty()) {
        return true;
    }
    false
}

/// Spawn the scoped background Windows UIA streaming watcher on a dedicated OS thread.
/// Completely dormant when no Antigravity turn is active.
#[cfg(windows)]
pub fn spawn_uia_stream_watcher(hub: Arc<StateHub>) {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        hub.attach_runtime(h);
    }
    std::thread::Builder::new()
        .name("uia-stream-watcher".to_string())
        .stack_size(512 * 1024)
        .spawn(move || {
            let Some(mut reader) = win_uia::UiaReader::new() else {
                eprintln!("[uia] Failed to initialize Windows UI Automation; falling back to transcript watcher.");
                return;
            };

            let mut last_turn_epoch: u64 = 0;
            let mut last_baseline_epoch: u64 = 0;
            let mut last_prompt_sig = String::new();
            let mut prev_turn_prompt_sig = String::new();
            let mut last_completed_prompt_sig = String::new();
            let mut last_completed_text = String::new();
            let mut seen_working_this_turn = false;
            let mut baseline_text = String::new();
            let mut prev_delta_len: usize = 0;
            let mut stream_triggered = false;
            let mut sent_responding_signal = false;
            let mut last_waiting_kind: Option<WaitingKind> = None;
            let mut last_sent_bubbles: Vec<String> = Vec::new();
            let mut turn_completed_seen = false;
            let mut was_active = false;

            loop {
                let status = hub.uia_watch_status();
                if !status.active {
                    if was_active {
                        was_active = false;
                        if !last_prompt_sig.is_empty() {
                            prev_turn_prompt_sig = last_prompt_sig.clone();
                        }
                        seen_working_this_turn = false;
                        prev_delta_len = 0;
                        stream_triggered = false;
                        sent_responding_signal = false;
                        last_waiting_kind = None;
                        last_sent_bubbles.clear();
                        baseline_text.clear();
                        turn_completed_seen = false;
                        reader.clear_cache();
                    }
                    hub.wait_for_uia_turn();
                    continue;
                }

                // Reset per-turn tracking when a brand-new turn begins
                if !was_active || status.turn_epoch != last_turn_epoch {
                    was_active = true;
                    last_turn_epoch = status.turn_epoch;
                    last_baseline_epoch = status.baseline_epoch;
                    if !last_prompt_sig.is_empty() {
                        prev_turn_prompt_sig = last_prompt_sig.clone();
                    }
                    seen_working_this_turn = false;
                    prev_delta_len = 0;
                    stream_triggered = false;
                    sent_responding_signal = false;
                    last_waiting_kind = None;
                    last_sent_bubbles.clear();
                    baseline_text.clear();
                    turn_completed_seen = false;
                }

                // Snapshot current text as baseline after a mid-turn tool step so final streaming text isolates cleanly
                let need_baseline_refresh = status.baseline_epoch != last_baseline_epoch;

                if let Some(doc_text) = reader.read_chat_document_text() {
                    if let Some(parsed) = parse_active_agent_turn(&doc_text) {
                        // Guard against the new-turn DOM race: right after the user sends input,
                        // `PreInvocation` activates UIA before Electron renders the new "You said / Agent working"
                        // block, so the DOM briefly still shows the PREVIOUS completed "Agent said" reply.
                        if is_stale_completed_turn(
                            &parsed,
                            &last_completed_prompt_sig,
                            &last_completed_text,
                            &prev_turn_prompt_sig,
                            seen_working_this_turn,
                        ) {
                            if !seen_working_this_turn {
                                if !parsed.prompt_sig.is_empty() {
                                    last_completed_prompt_sig = parsed.prompt_sig.clone();
                                }
                                if !parsed.clean_text.is_empty() {
                                    last_completed_text = parsed.clean_text.clone();
                                }
                            }
                            hub.sleep_uia(Duration::from_millis(220));
                            continue;
                        }

                        if !parsed.is_agent_said {
                            seen_working_this_turn = true;
                        }

                        if !parsed.prompt_sig.is_empty() && parsed.prompt_sig != last_prompt_sig {
                            last_prompt_sig = parsed.prompt_sig.clone();
                            baseline_text.clear();
                            prev_delta_len = 0;
                            stream_triggered = false;
                            sent_responding_signal = false;
                            last_waiting_kind = None;
                            last_sent_bubbles.clear();
                            turn_completed_seen = false;
                        }

                        // Once this turn has already finished ("Agent said"), ignore subsequent DOM
                        // expansions (such as clicking "Worked for 7m") so tool logs never trigger responding.
                        if turn_completed_seen && parsed.is_agent_said {
                            hub.sleep_uia(Duration::from_millis(380));
                            continue;
                        }

                        if need_baseline_refresh {
                            last_baseline_epoch = status.baseline_epoch;
                            if last_waiting_kind.is_some() && parsed.waiting_kind.is_none() {
                                last_waiting_kind = None;
                                hub.on_uia_waiting_state(false, "", "");
                            }
                            if !parsed.is_agent_said {
                                baseline_text = parsed.clean_text.clone();
                                prev_delta_len = 0;
                                stream_triggered = false;
                                sent_responding_signal = false;
                                last_waiting_kind = None;
                                last_sent_bubbles.clear();
                                turn_completed_seen = false;
                                hub.sleep_uia(Duration::from_millis(380));
                                continue;
                            }
                        }
                        if parsed.waiting_kind.is_some() {
                            if let Some(kind) = parsed.waiting_kind {
                                if Some(kind) != last_waiting_kind {
                                    last_waiting_kind = Some(kind);
                                    let detail = match kind {
                                        WaitingKind::Choice => "choice",
                                        WaitingKind::Permission => "permission",
                                    };
                                    // If user has live draft text in the composer box without a clear
                                    // boundary, still enter `waiting` using the safe default prompt
                                    // instead of leaking user keystrokes or dropping the waiting state.
                                    let bubble = if parsed.composer_has_draft {
                                        extract_waiting_question("", kind)
                                    } else {
                                        let delta = extract_delta_after_baseline(&parsed.clean_text, &baseline_text);
                                        let q_src = if delta.is_empty() {
                                            parsed.clean_text.as_str()
                                        } else {
                                            delta
                                        };
                                        extract_waiting_question(q_src, kind)
                                    };
                                    hub.on_uia_waiting_state(true, detail, &bubble);
                                }
                            }
                        } else {
                            if last_waiting_kind.is_some() {
                                last_waiting_kind = None;
                                if parsed.is_agent_said {
                                    let delta = extract_delta_after_baseline(&parsed.clean_text, &baseline_text);
                                    let ready = extract_streaming_ready_sentences(delta, true, 3, 96);
                                    hub.on_uia_stream_update(ready, true);
                                    turn_completed_seen = true;
                                    if !parsed.prompt_sig.is_empty() {
                                        last_completed_prompt_sig = parsed.prompt_sig.clone();
                                    }
                                    if !parsed.clean_text.is_empty() {
                                        last_completed_text = parsed.clean_text.clone();
                                    }
                                    hub.mark_turn_ended();
                                    hub.sleep_uia(Duration::from_millis(380));
                                    continue;
                                }
                                hub.on_uia_waiting_state(false, "", "");
                                // Re-anchor baseline right after leaving a permission/choice prompt
                                // so lingering command-card text never triggers a false `responding` bubble.
                                baseline_text = parsed.clean_text.clone();
                                prev_delta_len = 0;
                                hub.sleep_uia(Duration::from_millis(380));
                                continue;
                            }
                            if parsed.composer_has_draft {
                                // User is actively typing in the composer box without a preceding
                                // `Message input` / `Good response` boundary: skip streaming so
                                // live user keystrokes never leak into assistant bubbles.
                                hub.sleep_uia(Duration::from_millis(380));
                                continue;
                            }
                            let delta = extract_delta_after_baseline(&parsed.clean_text, &baseline_text);
                            let delta_len = delta.chars().count();

                            if delta_len > 0 {
                                let grew = prev_delta_len > 0 && delta_len > prev_delta_len && delta_len >= 10;
                                let substantial = (delta_len >= 24
                                    && (parsed.is_agent_said || parser_regexes().term_punct.is_match(delta)))
                                    || (parsed.is_agent_said && delta_len >= 4);

                                if !stream_triggered && (grew || substantial) {
                                    stream_triggered = true;
                                }

                                if stream_triggered {
                                    let ready = extract_streaming_ready_sentences(
                                        delta,
                                        parsed.is_agent_said,
                                        3,
                                        96,
                                    );
                                    let bubbles_changed = !ready.is_empty() && ready != last_sent_bubbles;
                                    if !sent_responding_signal || bubbles_changed || parsed.is_agent_said {
                                        sent_responding_signal = true;
                                        if bubbles_changed {
                                            last_sent_bubbles = ready.clone();
                                        }
                                        hub.on_uia_stream_update(ready, parsed.is_agent_said);
                                    }
                                }
                            }
                            prev_delta_len = delta_len;

                            if parsed.is_agent_said {
                                turn_completed_seen = true;
                                if !parsed.prompt_sig.is_empty() {
                                    last_completed_prompt_sig = parsed.prompt_sig.clone();
                                }
                                if !parsed.clean_text.is_empty() {
                                    last_completed_text = parsed.clean_text.clone();
                                }
                                hub.mark_turn_ended();
                            }
                        }
                    }
                }

                hub.sleep_uia(Duration::from_millis(380));
            }
        })
        .ok();
}

#[cfg(not(windows))]
pub fn spawn_uia_stream_watcher(_hub: Arc<StateHub>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_working_steps_as_empty_and_streaming_text_cleanly() {
        let working_only = "\
You said
일단 커밋하고 A안을 적용해주세요.
3m ago
Copy
Undo to this point
Agent working
Fix bridgeOrigin initialization order bug
Done
Inspect Antigravity window UIA accessibility tree
In progress
Preparing tool calls (3)
Running inspect Antigravity TextPattern and chat markers
2m 41s
Message input
Ask anything, @ to mention, / for actions";

        let parsed = parse_active_agent_turn(working_only).unwrap();
        assert!(!parsed.is_agent_said);
        assert!(parsed.clean_text.is_empty(), "got: {:?}", parsed.clean_text);

        let streaming = "\
You said
일단 커밋하고 A안을 적용해주세요.
3m ago
Copy
Undo to this point
Agent working
Fix bridgeOrigin initialization order bug
Done
네, 원본 PNG 에셋을 전혀 수정하지 않고도 현재 WebGL2 뷰어(
\u{FFFC}
engine.js
)의 렌더링 파이프라인에서 충분히 완화할 수 있습니다.
두 번째 문장도 지금 스트리밍 중
Scroll to Top
Message input
Ask anything, @ to mention, / for actions";

        let parsed2 = parse_active_agent_turn(streaming).unwrap();
        assert!(!parsed2.is_agent_said);
        assert!(parsed2.clean_text.contains("WebGL2 뷰어(engine.js)의 렌더링 파이프라인에서 충분히 완화할 수 있습니다."));
        let ready = extract_streaming_ready_sentences(&parsed2.clean_text, false, 3, 96);
        assert_eq!(ready.len(), 1);
        assert!(ready[0].contains("engine.js"));
    }

    #[test]
    fn isolates_delta_after_mid_turn_baseline() {
        let base = "먼저 파일 상태를 확인해 보겠습니다.";
        let full = "먼저 파일 상태를 확인해 보겠습니다.\n모든 수정이 완료되었습니다. 빌드도 통과했습니다.";
        let delta = extract_delta_after_baseline(full, base);
        assert_eq!(delta, "모든 수정이 완료되었습니다. 빌드도 통과했습니다.");
    }

    #[test]
    fn detects_permission_and_choice_waiting_prompts() {
        let perm_doc = "\
You said
빌드해줘
1m ago
Agent working
Run build command
Allow
Always Allow
Deny
Message input
Ask anything, @ to mention, / for actions";
        let p = parse_active_agent_turn(perm_doc).unwrap();
        assert_eq!(p.waiting_kind, Some(WaitingKind::Permission));

        let choice_doc = "\
You said
어떻게 할까?
1m ago
Agent working
Option A
Other
Skip
Submit
Message input";
        let c = parse_active_agent_turn(choice_doc).unwrap();
        assert_eq!(c.waiting_kind, Some(WaitingKind::Choice));
        assert!(extract_waiting_question("어떤 방식을 선택할까요?\nOption A", WaitingKind::Choice)
            .contains("어떤 방식을 선택할까요?"));
        assert!(extract_waiting_question("Run build command", WaitingKind::Permission)
            .contains("진행할까요?"));

        let multi_choice_doc = "\
You said
종료 시각 설정 만들어줘
1m ago
Agent working
Asking 3 questions
Waiting for user input..
종료 시각을 바꾸는 인터페이스는 어떤 형태가 편하신가요?
3/3
1 (Recommended) 클릭해서 시각만 입력하는 가벼운 bat/PowerShell 스크립트
2 시각을 고를 수 있는 작은 창(GUI) 형태
3 Other (write your answer)
Skip
Submit ↵
Ask anything, @ to mention, / for actions";
        let mc = parse_active_agent_turn(multi_choice_doc).unwrap();
        assert_eq!(mc.waiting_kind, Some(WaitingKind::Choice));
        assert!(!mc.clean_text.contains("Waiting for user input"));
        assert!(extract_waiting_question(&mc.clean_text, WaitingKind::Choice)
            .contains("종료 시각을 바꾸는 인터페이스는"));
    }

    #[test]
    fn excludes_earlier_mid_turn_text_and_expanded_tool_logs() {
        let multi_block = "\
You said
수정하고 커밋해줘
2m ago
Agent said
Worked for 7m >
주요 코드 수정을 완료했고 백그라운드 테스트를 실행 중입니다.
Worked for 8m >
6/6 steps
Analyzed example.md#L1-500
Edited viewer/rig.js
Ran command cargo test
Show output
요청하신 5가지 개선 사항을 모두 완료했습니다.
Message input";

        let parsed = parse_active_agent_turn(multi_block).unwrap();
        assert!(parsed.is_agent_said);
        assert!(parsed.clean_text.contains("요청하신 5가지 개선 사항을 모두 완료했습니다."));
        assert!(!parsed.clean_text.contains("백그라운드 테스트"), "old mid-turn leaked: {:?}", parsed.clean_text);
        assert!(!parsed.clean_text.contains("Analyzed example.md"), "tool log leaked: {:?}", parsed.clean_text);
        assert!(!parsed.clean_text.contains("Edited viewer/rig.js"), "tool log leaked: {:?}", parsed.clean_text);
    }

    #[test]
    fn ignores_user_composer_draft_and_model_selector_tooltips() {
        // Case 1: User typing while `Agent working` ("Ask anything," replaced by live text above "Add Context")
        let typing_while_working = "\
You said
코드 검수해줘
1m ago
Agent working
Inspecting codebase
12s
문제가
Add Context
Planning
Select model: Gemini 4 Neon (High)
Send";
        let p1 = parse_active_agent_turn(typing_while_working).unwrap();
        assert!(p1.composer_has_draft);
        assert!(!p1.clean_text.contains("Add Context"));
        assert!(!p1.clean_text.contains("Select model"));

        // Case 2: User typing after `Agent said` + `Good response` bar + hovering model picker
        let typing_after_reply = "\
You said
코드 검수해줘
2m ago
Agent said
모든 검수와 빌드가 완료되었습니다.
Good response
Bad response
문제가 두 개 더 있어요
Add Context
Select model: Gemini 4 Neon (High)
Send";
        let p2 = parse_active_agent_turn(typing_after_reply).unwrap();
        assert!(p2.is_agent_said);
        assert!(!p2.composer_has_draft);
        assert_eq!(p2.clean_text, "모든 검수와 빌드가 완료되었습니다.");
        assert!(!p2.clean_text.contains("문제가 두 개"));
        assert!(!p2.clean_text.contains("Add Context"));
        assert!(!p2.clean_text.contains("Select model"));

        // Case 3: Hover tooltip appearing in document even without "Add Context"
        let tooltip_only = "\
You said
안녕
Agent working
Select model: Gemini 4 Neon (High)
Message input";
        let p3 = parse_active_agent_turn(tooltip_only).unwrap();
        assert!(p3.clean_text.is_empty(), "tooltip leaked: {:?}", p3.clean_text);
    }

    #[test]
    fn ignores_stale_previous_completed_reply_on_new_turn_start() {
        let prev_completed = ParsedAgentTurn {
            prompt_sig: "이전 요청입니다".to_string(),
            is_agent_said: true,
            waiting_kind: None,
            composer_has_draft: false,
            clean_text: "이전 응답을 완료했습니다.".to_string(),
        };
        // Right after user sends a new prompt, DOM still shows previous `Agent said`
        assert!(is_stale_completed_turn(
            &prev_completed,
            "이전 요청입니다",
            "이전 응답을 완료했습니다.",
            "이전 요청입니다",
            false
        ));
        // Even if `Stop` beat UIA before `last_completed_prompt_sig` was recorded,
        // `prev_turn_prompt_sig` still catches the stale `Agent said` before `Agent working` renders
        assert!(is_stale_completed_turn(
            &prev_completed,
            "",
            "",
            "이전 요청입니다",
            false
        ));
        // Even on Turn 1 after app launch or after switching conversations (when all
        // previous-turn signatures are empty), an `Agent said` block seen before
        // `Agent working` renders is still treated as stale so it never replays.
        assert!(is_stale_completed_turn(
            &prev_completed,
            "",
            "",
            "",
            false
        ));
        // Once the new turn renders `Agent working`, never treat it as stale
        let new_working = ParsedAgentTurn {
            prompt_sig: "새 요청입니다".to_string(),
            is_agent_said: false,
            waiting_kind: None,
            composer_has_draft: false,
            clean_text: "새 응답 스트리밍 중입니다.".to_string(),
        };
        assert!(!is_stale_completed_turn(
            &new_working,
            "이전 요청입니다",
            "이전 응답을 완료했습니다.",
            "이전 요청입니다",
            false
        ));
        // Once the new turn completes with a new prompt & reply, allow it cleanly
        let new_done = ParsedAgentTurn {
            prompt_sig: "새 요청입니다".to_string(),
            is_agent_said: true,
            waiting_kind: None,
            composer_has_draft: false,
            clean_text: "새 응답이 완료되었습니다.".to_string(),
        };
        assert!(!is_stale_completed_turn(
            &new_done,
            "이전 요청입니다",
            "이전 응답을 완료했습니다.",
            "이전 요청입니다",
            true
        ));
        // Repeated identical user prompt (e.g. "계속해줘") with a brand-new reply after Agent working must pass
        let repeated_prompt_new_reply = ParsedAgentTurn {
            prompt_sig: "계속해줘".to_string(),
            is_agent_said: true,
            waiting_kind: None,
            composer_has_draft: false,
            clean_text: "다음 단계도 완료했습니다.".to_string(),
        };
        assert!(!is_stale_completed_turn(
            &repeated_prompt_new_reply,
            "계속해줘",
            "첫 번째 단계를 완료했습니다.",
            "계속해줘",
            true
        ));
    }

    #[test]
    fn parses_korean_localized_antigravity_ui_turns_and_waiting_prompts() {
        // 1. Working turn with Korean checklist statuses, elapsed timer, and composer footer
        let ko_working = "\
사용자가 말함
상태 연동 원인을 분석해주세요.
just now
복사
이 시점까지 실행취소
에이전트 작업 중
Inspect Korean UIA markers
진행 중
Upgrade Antigravity watcher
시작되지 않음
Probing live Korean UIA markers
21s
메시지 입력란
대화: Codex And Agy Integration Analysis
무엇이든 물어보세요, @로 멘션, /로 작업
컨텍스트 추가
모델 선택, 현재: Gemini Neon 높음.
취소(Ctrl+D)";
        let pw = parse_active_agent_turn(ko_working).expect("Korean working turn must parse");
        assert!(!pw.is_agent_said);
        assert!(!pw.composer_has_draft);
        assert!(pw.clean_text.is_empty(), "working chrome leaked: {:?}", pw.clean_text);

        // 2. Completed turn (`에이전트가 말함` + `7m 동안 작업함` + action bar + user draft)
        let ko_done = "\
사용자가 말함
원인을 분석해주세요.
13m ago
복사
이 시점까지 실행취소
에이전트가 말함
7m 동안 작업함
한국어 UI 로케일 변경 때문에 UIA 파서가 동작하지 않았습니다.
복사
대화 분기
대답이 마음에 들어요
대답이 마음에 들지 않아요
추가 질문 작성 중
컨텍스트 추가";
        let pd = parse_active_agent_turn(ko_done).expect("Korean completed turn must parse");
        assert!(pd.is_agent_said);
        assert!(!pd.composer_has_draft);
        assert_eq!(
            pd.clean_text,
            "한국어 UI 로케일 변경 때문에 UIA 파서가 동작하지 않았습니다."
        );

        // 3. Korean permission approval prompt
        let ko_perm = "\
사용자가 말함
빌드해줘
1분 전
에이전트 작업 중
명령 실행 승인 요청
허용
항상 허용
거부
메시지 입력란
무엇이든 물어보세요, @로 멘션, /로 작업";
        let pp = parse_active_agent_turn(ko_perm).expect("Korean permission prompt must parse");
        assert_eq!(pp.waiting_kind, Some(WaitingKind::Permission));

        // 4. Korean multiple-choice prompt
        let ko_choice = "\
사용자가 말함
어떤 방식이 좋을까?
방금 전
에이전트 작업 중
사용자 입력 대기 중...
어떤 방식으로 진행할까요?
1 옵션 A
2 기타 (직접 입력)
건너뛰기
제출 ↵
메시지 입력란";
        let pc = parse_active_agent_turn(ko_choice).expect("Korean choice prompt must parse");
        assert_eq!(pc.waiting_kind, Some(WaitingKind::Choice));
        assert!(extract_waiting_question(&pc.clean_text, WaitingKind::Choice)
            .contains("어떤 방식으로 진행할까요?"));

        // 5. Korean composer live draft while working (no `메시지 입력란` placeholder)
        let ko_draft = "\
사용자가 말함
확인해줘
에이전트 작업 중
파일 확인 중
12초
다음 질문 입력 중
컨텍스트 추가
모델 선택, 현재: Gemini Neon 높음.";
        let pdr = parse_active_agent_turn(ko_draft).expect("Korean draft turn must parse");
        assert!(pdr.composer_has_draft);
    }

    #[test]
    fn suppresses_expanded_ran_tool_summaries_and_stale_expanded_turns() {
        let expanded_working = "\
사용자가 말함
CSS 확인해줘
방금 전
에이전트 작업 중
Worked for <1s ▾
Thought for 4s ▾
Initial analysis points to a CSS positioning bug in style.css that needs inspection.
Ran inspect error-banner and hud-hidden CSS
✓ Ran inspect error-banner and hud-hidden CSS.
Ran 한글 명령 요약 테스트
Ran inspect error-banner and hud-hidden CSS Select-String -Path viewer\\style.css -Pattern \"error-banner|hud-hidden\" -Context 2,12 --verbose --extra-flag
Ran
\u{FFFC}
inspect error-banner and hud-hidden CSS
Hide output
Command exited with code 0.
viewer\\style.css:2259: .error-banner {
test result: ok. 60 passed; 0 failed
메시지 입력란";
        let p = parse_active_agent_turn(expanded_working).expect("expanded working turn parses");
        assert!(!p.is_agent_said);
        assert!(
            p.clean_text.is_empty(),
            "expanded Ran/thought/output logs must never leak into bubbles, got: {:?}",
            p.clean_text
        );

        // Expanded Thought block during active `Agent working` (no tool step yet) must stay silent
        let expanded_thought_only = "\
사용자가 말함
원인 찾아줘
방금 전
에이전트 작업 중
Thought for 6s ▾
Initial reasoning about why the hook fired before transcript flush.
메시지 입력란";
        let pt = parse_active_agent_turn(expanded_thought_only).expect("expanded thought parses");
        assert!(pt.clean_text.is_empty(), "expanded Thought prose leaked: {:?}", pt.clean_text);

        // Completed turn with expanded thought + tool + Hide output must still extract ONLY the final Korean reply
        let expanded_done = "\
사용자가 말함
수정해줘
1분 전
에이전트가 말함
Worked for 2m ▾
Thought for 5s
Internal English reasoning before editing the file.
Ran 한글 빌드 확인
Hide output
Command exited with code 0.
viewer\\index.html:1770: const prevCueReady = armCueReady;
두 가지 문제를 모두 수정하고 빌드까지 완료했습니다.
복사
대답이 마음에 들어요";
        let pd = parse_active_agent_turn(expanded_done).expect("expanded completed turn parses");
        assert!(pd.is_agent_said);
        assert_eq!(pd.clean_text, "두 가지 문제를 모두 수정하고 빌드까지 완료했습니다.");

        // Expanding a completed previous turn must still be treated as stale when its tail matches
        let expanded_prev = ParsedAgentTurn {
            prompt_sig: "이전 질문".to_string(),
            is_agent_said: true,
            waiting_kind: None,
            composer_has_draft: false,
            clean_text: "추가로 펼쳐진 문장\n이전 턴의 최종 응답입니다.".to_string(),
        };
        assert!(is_stale_completed_turn(
            &expanded_prev,
            "이전 질문",
            "이전 턴의 최종 응답입니다.",
            "이전 질문",
            true
        ));
    }
}
