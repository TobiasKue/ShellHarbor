//! Subagents of a Claude Code session, read from Claude Code's own transcripts (read-only).
//!
//! Claude Code writes each subagent of session `<sid>` to
//! `~/.claude/projects/<cwd-slug>/<sid>/subagents/agent-<id>.jsonl` (one JSON record per line)
//! with `agent-<id>.meta.json` next to it (`agentType`, `description`, `finished`, …). Only the
//! `subagents` folder of a session the UI asks for is read; nothing watches `~/.claude`.
//!
//! Status rule: `done` when the meta file says `"finished": true` (Claude Code sets it when the
//! subagent returns); otherwise `running`, unless the transcript has been quiet for
//! [`STALE_S`] (Claude quit or crashed, or an older Claude Code without the flag): `stale`.
//! The parent transcript is not scanned for the `tool_result`: it can be many megabytes, and
//! for background subagents that result arrives right at launch.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// A subagent without a `finished` flag counts as stale after this much silence.
const STALE_S: u64 = 30 * 60;
/// Bytes processed per read call; the UI asks again while `more` is set.
const READ_BUDGET: u64 = 4 << 20;
/// Tool results and tool inputs are cut to this many characters.
const RESULT_CHARS: usize = 4000;
/// Assistant texts and prompts longer than this are cut (the transcript keeps the full text).
const TEXT_CHARS: usize = 100_000;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub agent_id: String,
    pub description: String,
    pub agent_type: String,
    /// Unix milliseconds.
    pub started: u64,
    /// Unix milliseconds of the last write to the transcript.
    pub last_activity: u64,
    /// `running`, `done` or `stale`.
    pub status: &'static str,
    /// The worktree a subagent started with its own worktree works in (`worktreePath` in the
    /// meta file); `None` when it works in its parent's directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Entry {
    /// A message to the subagent (its task, or a later message).
    Prompt { text: String, ts: String },
    /// Assistant text.
    Text { text: String, ts: String },
    /// A tool call: `arg` is the key argument (file path, command …), `input` the full input, cut.
    Tool {
        id: String,
        name: String,
        arg: String,
        input: String,
        ts: String,
    },
    /// Result of the tool call `id`, cut to [`RESULT_CHARS`].
    Result {
        id: String,
        text: String,
        error: bool,
        truncated: bool,
        ts: String,
    },
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub entries: Vec<Entry>,
    /// Where the next read starts (after the last complete line).
    pub offset: u64,
    /// The file is shorter than the requested offset (rewritten): entries start from the beginning.
    pub reset: bool,
    /// More complete lines are waiting beyond the budget.
    pub more: bool,
}

fn claude_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    harbor_protocol::home_dir().map(|h| h.join(".claude"))
}

/// Session and agent ids are UUIDs or hex strings; anything else could leave the folder.
fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

static DIRS: Mutex<Option<HashMap<String, PathBuf>>> = Mutex::new(None);

/// `projects/<slug>/<sid>/subagents` of a session; one `read_dir` of `projects` until found.
fn subagent_dir(sid: &str) -> Option<PathBuf> {
    if !valid_id(sid) {
        return None;
    }
    if let Some(p) = DIRS.lock().ok()?.as_ref().and_then(|m| m.get(sid)) {
        if p.is_dir() {
            return Some(p.clone());
        }
    }
    let found = find_subagent_dir(&claude_dir()?.join("projects"), sid)?;
    DIRS.lock()
        .ok()?
        .get_or_insert_with(HashMap::new)
        .insert(sid.to_string(), found.clone());
    Some(found)
}

fn find_subagent_dir(projects: &Path, sid: &str) -> Option<PathBuf> {
    std::fs::read_dir(projects)
        .ok()?
        .flatten()
        .map(|e| e.path().join(sid).join("subagents"))
        .find(|p| p.is_dir())
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Unix milliseconds of an ISO 8601 UTC timestamp such as `2026-12-09T07:35:12.345Z`.
fn parse_iso_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let frac = match s.get(19..20) {
        Some(".") => {
            let digits: String = s[20..].chars().take_while(|c| c.is_ascii_digit()).collect();
            format!("{digits:0<3}")[..3].parse::<i64>().ok()?
        }
        _ => 0,
    };
    // Days from civil (Howard Hinnant).
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total = ((days * 24 + hh) * 60 + mm) * 60 + ss;
    u64::try_from(total * 1000 + frac).ok()
}

/// Timestamp of the first record (the task prompt), read from at most 256 KiB.
fn first_timestamp(path: &Path) -> Option<u64> {
    let mut line = String::new();
    BufReader::new(File::open(path).ok()?.take(256 << 10))
        .read_line(&mut line)
        .ok()?;
    let v: Value = serde_json::from_str(line.trim_end()).ok()?;
    parse_iso_ms(v.get("timestamp")?.as_str()?)
}

fn status_of(meta: &Value, last_activity_ms: u64, now_ms: u64) -> &'static str {
    if meta.get("finished").and_then(Value::as_bool) == Some(true) {
        "done"
    } else if now_ms.saturating_sub(last_activity_ms) > STALE_S * 1000 {
        "stale"
    } else {
        "running"
    }
}

fn list_in(dir: &Path, now_ms: u64) -> Vec<SubagentInfo> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_prefix("agent-").and_then(|n| n.strip_suffix(".jsonl")) else {
            continue;
        };
        let path = e.path();
        let Ok(md) = e.metadata() else { continue };
        let meta: Value = std::fs::read(dir.join(format!("agent-{id}.meta.json")))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null);
        let last = md.modified().map(ms).unwrap_or(0);
        let started = md
            .created()
            .ok()
            .map(ms)
            .filter(|&t| t > 0)
            .or_else(|| first_timestamp(&path))
            .unwrap_or(last);
        let text = |k: &str| meta.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        out.push(SubagentInfo {
            agent_id: id.to_string(),
            description: text("description"),
            agent_type: text("agentType"),
            started,
            last_activity: last,
            status: status_of(&meta, last, now_ms),
            worktree_path: Some(text("worktreePath")).filter(|p| !p.is_empty()),
        });
    }
    out.sort_by(|a, b| a.started.cmp(&b.started).then_with(|| a.agent_id.cmp(&b.agent_id)));
    out
}

/// Subagents of a Claude Code session, oldest first; empty if it has none (yet).
pub fn list(sid: &str) -> Vec<SubagentInfo> {
    match subagent_dir(sid) {
        Some(dir) => list_in(&dir, ms(SystemTime::now())),
        None => Vec::new(),
    }
}

/// Reads complete transcript lines of one subagent from byte `offset`.
pub fn read(sid: &str, agent_id: &str, offset: u64) -> Result<Chunk, String> {
    if !valid_id(agent_id) {
        return Err("invalid agent id".into());
    }
    let dir = subagent_dir(sid).ok_or_else(|| "transcript not found".to_string())?;
    read_file(&dir.join(format!("agent-{agent_id}.jsonl")), offset, READ_BUDGET)
}

fn read_file(path: &Path, offset: u64, budget: u64) -> Result<Chunk, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let reset = offset > len;
    let start = if reset { 0 } else { offset };
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(f);
    let mut pos = start;
    let mut entries = Vec::new();
    let mut line = Vec::new();
    let mut more = false;
    loop {
        if pos - start >= budget {
            more = pos < len;
            break;
        }
        line.clear();
        let n = r.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
        // End of file or a line still being written: read it next time.
        if n == 0 || line.last() != Some(&b'\n') {
            break;
        }
        pos += n as u64;
        parse_line(&line, &mut entries);
    }
    Ok(Chunk {
        entries,
        offset: pos,
        reset,
        more,
    })
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// Appends the entries of one transcript record; other record kinds (attachments, API request
/// logs, …) and thinking blocks are skipped.
fn parse_line(line: &[u8], out: &mut Vec<Entry>) {
    // Cheap pre-filter: most bytes are API request records.
    if !contains(line, b"\"user\"") && !contains(line, b"\"assistant\"") {
        return;
    }
    let Ok(v) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
    if kind != "user" && kind != "assistant" {
        return;
    }
    if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return;
    }
    let ts = v.get("timestamp").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
        return;
    };
    if let Some(s) = content.as_str() {
        if !s.trim().is_empty() {
            let text = cut(s, TEXT_CHARS).0;
            out.push(if kind == "user" {
                Entry::Prompt { text, ts }
            } else {
                Entry::Text { text, ts }
            });
        }
        return;
    }
    for block in content.as_array().into_iter().flatten() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                let s = block.get("text").and_then(Value::as_str).unwrap_or("");
                if s.trim().is_empty() {
                    continue;
                }
                let text = cut(s, TEXT_CHARS).0;
                let ts = ts.clone();
                out.push(if kind == "user" {
                    Entry::Prompt { text, ts }
                } else {
                    Entry::Text { text, ts }
                });
            }
            Some("tool_use") => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("?").to_string();
                let input = block.get("input").cloned().unwrap_or(Value::Null);
                out.push(Entry::Tool {
                    id: block.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    arg: key_arg(&name, &input),
                    input: cut(&serde_json::to_string_pretty(&input).unwrap_or_default(), RESULT_CHARS).0,
                    name,
                    ts: ts.clone(),
                });
            }
            Some("tool_result") => {
                let (text, truncated) = cut(&result_text(block.get("content")), RESULT_CHARS);
                out.push(Entry::Result {
                    id: block
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    text,
                    error: block.get("is_error").and_then(Value::as_bool) == Some(true),
                    truncated,
                    ts: ts.clone(),
                });
            }
            _ => {}
        }
    }
}

fn result_text(c: Option<&Value>) -> String {
    match c {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|i| match i.get("type").and_then(Value::as_str) {
                Some("text") => i.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                Some(other) => format!("[{other}]"),
                None => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The argument that says what a tool call does: a file path, a command, a pattern …
fn key_arg(name: &str, input: &Value) -> String {
    let s = |k: &str| input.get(k).and_then(Value::as_str);
    let arg = match name {
        "Read" | "Write" | "Edit" | "MultiEdit" => s("file_path").map(str::to_string),
        "NotebookEdit" => s("notebook_path").map(str::to_string),
        "Bash" => s("command").map(|c| c.lines().next().unwrap_or("").to_string()),
        "Grep" => s("pattern").map(|p| match s("path") {
            Some(path) => format!("{p}  {path}"),
            None => p.to_string(),
        }),
        "Glob" => s("pattern").map(str::to_string),
        "WebFetch" => s("url").map(str::to_string),
        "WebSearch" => s("query").map(str::to_string),
        "Agent" | "Task" => s("description").map(str::to_string),
        "Skill" => s("skill").map(str::to_string),
        "TodoWrite" => input
            .get("todos")
            .and_then(Value::as_array)
            .map(|t| format!("{} todos", t.len())),
        _ => None,
    };
    // Unknown tools: the first string argument.
    let arg = arg.or_else(|| {
        input
            .as_object()?
            .values()
            .find_map(Value::as_str)
            .map(|v| v.lines().next().unwrap_or("").to_string())
    });
    cut(&arg.unwrap_or_default(), 200).0
}

/// At most `max` characters of `s`, and whether it was cut.
fn cut(s: &str, max: usize) -> (String, bool) {
    match s.char_indices().nth(max) {
        Some((i, _)) => (format!("{}…", &s[..i]), true),
        None => (s.to_string(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const PROMPT: &str = r#"{"type":"user","isSidechain":true,"agentId":"a1","timestamp":"2026-01-02T03:04:05.678Z","message":{"role":"user","content":"Find the bug in parser.rs"}}"#;
    const BLOB: &str =
        r#"{"type":"api-request-blob","message":{"role":"user","content":[{"type":"text","text":"system"}]}}"#;
    const TOOL: &str = r#"{"type":"assistant","timestamp":"2026-01-02T03:04:06Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hm"},{"type":"text","text":"Looking."},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"cargo test\necho done","description":"run"}}]}}"#;
    const RESULT: &str = r#"{"type":"user","timestamp":"2026-01-02T03:04:07Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":[{"type":"text","text":"1 failed"}]}]}}"#;
    const META: &str =
        r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"<system-reminder>x</system-reminder>"}}"#;
    const FINAL: &str = r#"{"type":"assistant","timestamp":"2026-01-02T03:05:00Z","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Report: fixed."}]}}"#;

    fn entries(lines: &[&str]) -> Vec<Entry> {
        let mut out = Vec::new();
        for l in lines {
            parse_line(l.as_bytes(), &mut out);
        }
        out
    }

    #[test]
    fn parses_prompt_text_tools_and_results() {
        let e = entries(&[PROMPT, BLOB, TOOL, RESULT, META, FINAL]);
        assert_eq!(e.len(), 5);
        assert_eq!(
            e[0],
            Entry::Prompt {
                text: "Find the bug in parser.rs".into(),
                ts: "2026-01-02T03:04:05.678Z".into()
            }
        );
        assert!(matches!(&e[1], Entry::Text { text, .. } if text == "Looking."));
        match &e[2] {
            Entry::Tool {
                id, name, arg, input, ..
            } => {
                assert_eq!((id.as_str(), name.as_str(), arg.as_str()), ("t1", "Bash", "cargo test"));
                assert!(input.contains("\"description\": \"run\""));
            }
            other => panic!("{other:?}"),
        }
        assert!(
            matches!(&e[3], Entry::Result { id, text, error: true, truncated: false, .. }
            if id == "t1" && text == "1 failed")
        );
        assert!(matches!(&e[4], Entry::Text { text, .. } if text == "Report: fixed."));
    }

    #[test]
    fn key_args_per_tool() {
        let j = |s: &str| serde_json::from_str::<Value>(s).unwrap();
        assert_eq!(key_arg("Read", &j(r#"{"file_path":"/a/b.rs","limit":3}"#)), "/a/b.rs");
        assert_eq!(key_arg("Grep", &j(r#"{"pattern":"fn x","path":"src"}"#)), "fn x  src");
        assert_eq!(key_arg("TodoWrite", &j(r#"{"todos":[{},{}]}"#)), "2 todos");
        assert_eq!(key_arg("mcp__x__y", &j(r#"{"n":1,"q":"hello\nworld"}"#)), "hello");
        assert_eq!(key_arg("Bash", &j(r#"{}"#)), "");
        assert_eq!(cut("äöü", 2), ("äö…".to_string(), true));
    }

    #[test]
    fn reads_incrementally_and_keeps_partial_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-a1.jsonl");
        let mut f = File::create(&path).unwrap();
        write!(f, "{PROMPT}\n{BLOB}\n{}", &TOOL[..20]).unwrap();
        let c = read_file(&path, 0, READ_BUDGET).unwrap();
        assert_eq!(c.entries.len(), 1);
        assert_eq!(c.offset as usize, PROMPT.len() + BLOB.len() + 2);
        assert!(!c.reset && !c.more);

        write!(f, "{}\n{RESULT}\n", &TOOL[20..]).unwrap();
        let c2 = read_file(&path, c.offset, READ_BUDGET).unwrap();
        assert_eq!(c2.entries.len(), 3);
        assert_eq!(c2.offset, std::fs::metadata(&path).unwrap().len());

        // Budget: stops after the first line, says there is more.
        let c3 = read_file(&path, 0, 10).unwrap();
        assert_eq!((c3.entries.len(), c3.more), (1, true));

        // A shorter file than the offset starts over.
        let c4 = read_file(&path, 1 << 30, READ_BUDGET).unwrap();
        assert!(c4.reset);
        assert_eq!(c4.entries.len(), 4);
    }

    #[test]
    fn lists_subagents_with_status() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        std::fs::write(d.join("agent-a1.jsonl"), format!("{PROMPT}\n")).unwrap();
        std::fs::write(
            d.join("agent-a1.meta.json"),
            r#"{"agentType":"Explore","description":"Find bug","finished":true}"#,
        )
        .unwrap();
        std::fs::write(d.join("agent-b2.jsonl"), format!("{PROMPT}\n")).unwrap();
        std::fs::write(
            d.join("agent-b2.meta.json"),
            r#"{"description":"Write tests","worktreePath":"/r/.claude/worktrees/agent-b2"}"#,
        )
        .unwrap();
        std::fs::write(d.join("other.txt"), "").unwrap();
        let now = ms(SystemTime::now());
        let list = list_in(d, now);
        assert_eq!(list.len(), 2);
        let a = list.iter().find(|x| x.agent_id == "a1").unwrap();
        assert_eq!(
            (a.description.as_str(), a.agent_type.as_str(), a.status),
            ("Find bug", "Explore", "done")
        );
        let b = list.iter().find(|x| x.agent_id == "b2").unwrap();
        assert_eq!(b.worktree_path.as_deref(), Some("/r/.claude/worktrees/agent-b2"));
        assert_eq!(a.worktree_path, None);
        assert_eq!(b.status, "running");
        assert!(b.started > 0 && b.last_activity > 0);
        // Quiet for longer than STALE_S without the flag: stale.
        let later = list_in(d, now + (STALE_S + 5) * 1000);
        let status = |id: &str| later.iter().find(|x| x.agent_id == id).unwrap().status;
        assert_eq!((status("a1"), status("b2")), ("done", "stale"));
    }

    #[test]
    fn finds_session_folder_and_rejects_bad_ids() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("-proj").join("s-1").join("subagents");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(find_subagent_dir(dir.path(), "s-1"), Some(sub));
        assert_eq!(find_subagent_dir(dir.path(), "s-2"), None);
        assert!(valid_id("71f322b2-1914-4cbf"));
        assert!(!valid_id("../x") && !valid_id("") && !valid_id("a/b"));
        assert!(read("s", "../../etc", 0).is_err());
    }

    #[test]
    fn parses_iso_timestamps() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-01-02T03:04:05.678Z"), Some(1_767_323_045_678));
        assert_eq!(parse_iso_ms("2000-03-01T00:00:00.5Z"), Some(951_868_800_500));
        assert_eq!(parse_iso_ms("nope"), None);
    }
}
