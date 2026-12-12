//! Status of Claude Code sessions running in our terminals.
//!
//! Read-only: the status files are written by the SessionPulse hook
//! (`sessions/<id>.json`, format v2, see SessionPulse's `docs/status-format.md`).
//! A status belongs to a terminal when the Claude process (`pid`) runs below
//! that terminal's shell.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

/// Status files older than this are ignored (sessions that ended without `SessionEnd`).
const MAX_AGE_S: u64 = 24 * 3600;

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(default)]
struct StatusFile {
    v: u32,
    id: String,
    title: String,
    label: String,
    state: String,
    detail: String,
    tool: Option<String>,
    activity: u64,
    updated: u64,
    #[serde(rename = "turnStarted")]
    turn_started: u64,
    #[serde(rename = "tasksDone")]
    tasks_done: u32,
    #[serde(rename = "tasksTotal")]
    tasks_total: u32,
    agents: u32,
    pid: Option<u32>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeStatus {
    /// Always `claude`; the app shares this shape with other agents (`AgentStatus` in `api.ts`).
    pub agent: &'static str,
    /// Shell pid of the terminal the session runs in.
    pub shell_pid: u32,
    pub session_id: String,
    pub title: String,
    /// `idle`, `working`, `waiting`, `done`, `ended`.
    pub state: String,
    pub detail: String,
    pub tool: Option<String>,
    pub activity: u64,
    pub turn_started: u64,
    pub tasks_done: u32,
    pub tasks_total: u32,
    pub agents: u32,
}

pub fn status_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("SESSIONPULSE_DIR") {
        return PathBuf::from(d);
    }
    // Same folder SessionPulse writes: Application Support on macOS, XDG state home on Linux,
    // `%USERPROFILE%\.sessionpulse` on Windows.
    if cfg!(windows) {
        return harbor_protocol::home_dir()
            .unwrap_or_else(|| PathBuf::from(r"C:\"))
            .join(".sessionpulse");
    }
    harbor_protocol::user_state_dir("SessionPulse", "sessionpulse")
}

#[cfg(target_os = "macos")]
fn parent_pid(pid: u32) -> Option<u32> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    (n == size).then_some(info.pbi_ppid)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn parent_pid(pid: u32) -> Option<u32> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    s.rsplit(')').next()?.split_whitespace().nth(1)?.parse().ok()
}

/// Windows: one Toolhelp32 snapshot per call of [`statuses`], not per lookup.
#[cfg(windows)]
pub fn parent_lookup() -> impl Fn(u32) -> Option<u32> {
    let procs = harbor_protocol::process::snapshot();
    move |pid| harbor_protocol::process::parent_in(&procs, pid)
}

#[cfg(unix)]
pub fn parent_lookup() -> impl Fn(u32) -> Option<u32> {
    parent_pid
}

/// The first of `shells` found among `pid` and its ancestors.
pub fn owning_shell(pid: u32, shells: &[u32], parent: impl Fn(u32) -> Option<u32>) -> Option<u32> {
    let mut p = pid;
    for _ in 0..32 {
        if shells.contains(&p) {
            return Some(p);
        }
        match parent(p) {
            Some(pp) if pp > 1 && pp != p => p = pp,
            _ => return None,
        }
    }
    None
}

fn now_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Is the file a current session (format v2, not ended, recently updated)?
fn is_live(f: &StatusFile, now: u64) -> bool {
    f.v == 2 && f.state != "ended" && now.saturating_sub(f.updated) <= MAX_AGE_S
}

fn pick(files: Vec<StatusFile>, shells: &[u32], parent: impl Fn(u32) -> Option<u32>) -> Vec<ClaudeStatus> {
    let now = now_s();
    // Per terminal the most recently updated session (after `/clear` or a restart
    // of claude, the old file may still be around).
    let mut best: HashMap<u32, StatusFile> = HashMap::new();
    for f in files {
        if !is_live(&f, now) {
            continue;
        }
        let Some(pid) = f.pid else { continue };
        let Some(shell) = owning_shell(pid, shells, &parent) else {
            continue;
        };
        if best.get(&shell).is_none_or(|b| f.updated > b.updated) {
            best.insert(shell, f);
        }
    }
    let mut out: Vec<ClaudeStatus> = best
        .into_iter()
        .map(|(shell_pid, f)| ClaudeStatus {
            agent: "claude",
            shell_pid,
            session_id: f.id,
            title: if f.title.is_empty() { f.label } else { f.title },
            state: f.state,
            detail: f.detail,
            tool: f.tool,
            activity: f.activity,
            turn_started: f.turn_started,
            tasks_done: f.tasks_done,
            tasks_total: f.tasks_total,
            agents: f.agents,
        })
        .collect();
    out.sort_by_key(|s| s.shell_pid);
    out
}

fn read_files() -> Vec<StatusFile> {
    let Ok(dir) = std::fs::read_dir(status_dir().join("sessions")) else {
        return Vec::new();
    };
    dir.flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .filter_map(|e| std::fs::read(e.path()).ok())
        .filter_map(|b| serde_json::from_slice::<StatusFile>(&b).ok())
        .collect()
}

/// Claude sessions running in the terminals with these shell pids.
pub fn statuses(shells: &[u32]) -> Vec<ClaudeStatus> {
    pick(read_files(), shells, parent_lookup())
}

/// Pid of the Claude process of the live session with this id (most recently updated file).
fn pid_in(files: Vec<StatusFile>, session_id: &str) -> Option<u32> {
    let now = now_s();
    files
        .into_iter()
        .filter(|f| f.id == session_id && is_live(f, now))
        .max_by_key(|f| f.updated)
        .and_then(|f| f.pid)
}

/// Pid of the Claude process running the session `session_id`, from SessionPulse's files.
pub fn pid_of_session(session_id: &str) -> Option<u32> {
    pid_in(read_files(), session_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(id: &str, pid: u32, state: &str, updated: u64) -> StatusFile {
        StatusFile {
            v: 2,
            id: id.into(),
            label: "folder".into(),
            state: state.into(),
            pid: Some(pid),
            updated,
            ..Default::default()
        }
    }

    #[test]
    fn matches_claude_below_a_terminal_shell() {
        // 300 (claude) → 200 (npx) → 100 (shell of terminal); 900 runs elsewhere.
        let parent = |p| match p {
            300 => Some(200),
            200 => Some(100),
            100 => Some(1),
            900 => Some(800),
            _ => None,
        };
        let now = now_s();
        let out = pick(
            vec![
                file("old", 300, "done", now - 50),
                file("new", 300, "working", now - 5),
                file("other", 900, "working", now),
                file("gone", 300, "ended", now),
                file("stale", 300, "working", now - MAX_AGE_S - 10),
            ],
            &[100],
            parent,
        );
        assert_eq!(out.len(), 1);
        assert_eq!((out[0].shell_pid, out[0].session_id.as_str()), (100, "new"));
        assert_eq!((out[0].agent, out[0].title.as_str()), ("claude", "folder"));
    }

    #[test]
    fn pid_of_live_session() {
        let now = now_s();
        let files = || {
            vec![
                file("a", 300, "done", now - 50),
                file("a", 301, "working", now - 5),
                file("b", 400, "ended", now),
                file("c", 500, "working", now - MAX_AGE_S - 10),
            ]
        };
        assert_eq!(pid_in(files(), "a"), Some(301));
        assert_eq!(pid_in(files(), "b"), None);
        assert_eq!(pid_in(files(), "c"), None);
        assert_eq!(pid_in(files(), "x"), None);
    }

    #[test]
    fn finds_own_parent() {
        let me = std::process::id();
        let parent = parent_lookup()(me).unwrap();
        assert!(parent > 1);
        assert_eq!(owning_shell(me, &[parent], parent_lookup()), Some(parent));
    }
}
