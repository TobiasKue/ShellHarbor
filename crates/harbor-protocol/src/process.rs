//! Process table queries for Windows, where there is no `/proc` and no terminal process group:
//! a Toolhelp32 snapshot gives pid, parent pid and executable name of every process. The tree
//! logic is plain Rust and tested on every platform.

/// One row of the process table.
#[derive(Clone, Debug, PartialEq)]
pub struct ProcEntry {
    pub pid: u32,
    pub ppid: u32,
    /// Executable file name, e.g. `pwsh.exe`.
    pub exe: String,
}

/// Helper processes the console host starts, never what the user runs.
const HELPERS: [&str; 2] = ["conhost.exe", "openconsole.exe"];

/// Display name of a process: the executable without `.exe` (`pwsh`, `claude`, `node`).
pub fn display_name(exe: &str) -> String {
    let lower = exe.to_ascii_lowercase();
    match lower.strip_suffix(".exe") {
        Some(_) => exe[..exe.len() - 4].to_string(),
        None => exe.to_string(),
    }
}

pub fn parent_in(procs: &[ProcEntry], pid: u32) -> Option<u32> {
    procs.iter().find(|p| p.pid == pid).map(|p| p.ppid)
}

/// What runs in the foreground of a terminal whose shell is `root`: the deepest descendant,
/// following the most recently listed child at each level (Toolhelp lists in creation order in
/// practice, it gives no start times). The shell itself if it has no children; `None` if `root`
/// is gone. Console helpers are skipped; a pid reused by an unrelated process could form a
/// cycle, hence the depth limit.
pub fn foreground_in(procs: &[ProcEntry], root: u32) -> Option<String> {
    let mut cur = procs.iter().find(|p| p.pid == root)?;
    for _ in 0..32 {
        let next = procs
            .iter()
            .rev()
            .find(|p| p.ppid == cur.pid && p.pid != cur.pid && !HELPERS.contains(&p.exe.to_ascii_lowercase().as_str()));
        match next {
            Some(n) => cur = n,
            None => break,
        }
    }
    Some(display_name(&cur.exe))
}

/// All processes of the machine; empty if the snapshot fails.
#[cfg(windows)]
pub fn snapshot() -> Vec<ProcEntry> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            out.push(ProcEntry {
                pid: e.th32ProcessID,
                ppid: e.th32ParentProcessID,
                exe: String::from_utf16_lossy(&e.szExeFile[..n]),
            });
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, exe: &str) -> ProcEntry {
        ProcEntry {
            pid,
            ppid,
            exe: exe.into(),
        }
    }

    #[test]
    fn names_drop_exe() {
        assert_eq!(display_name("pwsh.exe"), "pwsh");
        assert_eq!(display_name("Claude.EXE"), "Claude");
        assert_eq!(display_name("wsl"), "wsl");
    }

    #[test]
    fn foreground_follows_newest_child_and_skips_helpers() {
        let procs = vec![
            p(100, 1, "harbor-daemon.exe"),
            p(200, 100, "pwsh.exe"),
            p(210, 100, "conhost.exe"),
            p(300, 200, "git.exe"),
            p(310, 200, "node.exe"),
            p(311, 310, "conhost.exe"),
            p(400, 310, "claude.exe"),
        ];
        assert_eq!(foreground_in(&procs, 200).as_deref(), Some("claude"));
        assert_eq!(foreground_in(&procs, 300).as_deref(), Some("git"));
        assert_eq!(foreground_in(&procs, 999), None);
        assert_eq!(parent_in(&procs, 400), Some(310));
        assert_eq!(parent_in(&procs, 1), None);
    }

    #[test]
    fn foreground_survives_cycles() {
        let procs = vec![p(1, 2, "a.exe"), p(2, 1, "b.exe")];
        assert!(foreground_in(&procs, 1).is_some());
    }
}
