//! Shell integration: lets zsh report its current directory (OSC 7), which macOS' own
//! /etc/zshrc only does inside Terminal.app.

use std::path::Path;

const ZSHENV: &str = include_str!("zshenv.zsh");

/// Writes the integration below `dir` and returns the environment that activates it,
/// or nothing if `shell` is not zsh or the file cannot be written.
pub fn zsh_env(dir: &Path, shell: &str, user_zdotdir: Option<String>) -> Vec<(String, String)> {
    if Path::new(shell).file_name().and_then(|n| n.to_str()) != Some("zsh") {
        return Vec::new();
    }
    let zdot = dir.join("shell-integration").join("zsh");
    let written = std::fs::create_dir_all(&zdot).and_then(|_| std::fs::write(zdot.join(".zshenv"), ZSHENV));
    if written.is_err() {
        return Vec::new();
    }
    let ours = zdot.to_string_lossy().into_owned();
    let mut env = vec![("ZDOTDIR".to_string(), ours.clone())];
    if let Some(z) = user_zdotdir.filter(|z| *z != ours) {
        env.push(("SHELLHARBOR_ZDOTDIR".into(), z));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zsh_gets_zdotdir_and_keeps_users_own() {
        let dir = std::env::temp_dir().join(format!("harbor-int-{}", std::process::id()));
        let env = zsh_env(&dir, "/bin/zsh", Some("/u/.config/zsh".into()));
        let zdot = dir.join("shell-integration/zsh");
        assert_eq!(env[0], ("ZDOTDIR".into(), zdot.to_string_lossy().into_owned()));
        assert_eq!(env[1], ("SHELLHARBOR_ZDOTDIR".into(), "/u/.config/zsh".into()));
        assert!(zdot.join(".zshenv").exists());
        assert!(zsh_env(&dir, "/bin/bash", None).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
