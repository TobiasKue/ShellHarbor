//! Which program a new terminal starts when the client does not name one.

use std::ffi::OsStr;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq)]
pub struct Shell {
    pub program: String,
    pub args: Vec<String>,
}

/// Reads the environment of the daemon: `HARBOR_SHELL`, `$SHELL` and `PATH`.
pub fn detect() -> Shell {
    let var = |k: &str| std::env::var(k).ok().filter(|s| !s.trim().is_empty());
    let path = std::env::var_os("PATH").unwrap_or_default();
    choose(var("HARBOR_SHELL"), var("SHELL"), cfg!(windows), |name| {
        find_on_path(name, &path)
    })
}

/// `HARBOR_SHELL` wins on every platform. Otherwise Unix uses the login shell `$SHELL`
/// (fallback `/bin/zsh` on macOS, `/bin/sh` on Linux), Windows PowerShell 7 (`pwsh.exe`) when
/// it is on `PATH`, else Windows PowerShell (`powershell.exe`, part of Windows). Unix shells
/// start with `-l` (login shell), PowerShell with `-NoLogo`; anything else, e.g. `wsl.exe`,
/// without arguments.
pub fn choose(
    harbor_shell: Option<String>,
    unix_shell: Option<String>,
    windows: bool,
    find: impl Fn(&str) -> Option<PathBuf>,
) -> Shell {
    let program = match (harbor_shell, windows) {
        (Some(s), _) => s.trim().to_string(),
        (None, false) => unix_shell.unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".into()
            } else {
                "/bin/sh".into()
            }
        }),
        (None, true) => find("pwsh.exe")
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "powershell.exe".into()),
    };
    let args = if !windows {
        vec!["-l".to_string()]
    } else if matches!(stem(&program).as_str(), "pwsh" | "powershell") {
        vec!["-NoLogo".to_string()]
    } else {
        Vec::new()
    };
    Shell { program, args }
}

/// File name without directory and `.exe`, lower case: `C:\x\PWSH.EXE` → `pwsh`.
fn stem(program: &str) -> String {
    let name = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
}

/// First `dir/name` among the folders of a `PATH` value that is a file.
pub fn find_on_path(name: &str, path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<PathBuf> {
        None
    }

    #[test]
    fn unix_uses_login_shell() {
        let s = choose(None, Some("/usr/bin/fish".into()), false, none);
        assert_eq!(s.program, "/usr/bin/fish");
        assert_eq!(s.args, ["-l"]);
        let s = choose(Some("/bin/bash".into()), Some("/bin/zsh".into()), false, none);
        assert_eq!(s.program, "/bin/bash");
        assert_eq!(s.args, ["-l"]);
    }

    #[test]
    fn windows_prefers_pwsh_then_powershell() {
        let pwsh = |n: &str| (n == "pwsh.exe").then(|| PathBuf::from(r"C:\PS\pwsh.exe"));
        let s = choose(None, Some("/bin/zsh".into()), true, pwsh);
        assert_eq!(s.program, r"C:\PS\pwsh.exe");
        assert_eq!(s.args, ["-NoLogo"]);
        let s = choose(None, None, true, none);
        assert_eq!(s.program, "powershell.exe");
        assert_eq!(s.args, ["-NoLogo"]);
    }

    #[test]
    fn windows_harbor_shell_for_wsl_and_cmd() {
        let s = choose(Some("wsl.exe".into()), None, true, none);
        assert_eq!((s.program.as_str(), s.args.len()), ("wsl.exe", 0));
        let s = choose(Some(r"C:\Windows\System32\cmd.exe ".into()), None, true, none);
        assert_eq!(s.program, r"C:\Windows\System32\cmd.exe");
        assert!(s.args.is_empty());
        assert_eq!(
            choose(Some("PowerShell.exe".into()), None, true, none).args,
            ["-NoLogo"]
        );
    }

    #[test]
    fn path_lookup_finds_first_file() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        std::fs::write(b.path().join("pwsh.exe"), b"").unwrap();
        std::fs::create_dir(a.path().join("pwsh.exe")).unwrap(); // a folder does not count
        let path = std::env::join_paths([a.path(), b.path()]).unwrap();
        assert_eq!(find_on_path("pwsh.exe", &path), Some(b.path().join("pwsh.exe")));
        assert_eq!(find_on_path("nope.exe", &path), None);
    }
}
