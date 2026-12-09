//! "What did this session change?": snapshots of a worktree's full working state as a git tree.
//!
//! A snapshot is written like `git stash create` does, but without touching the user's index:
//! a copy of the worktree's index takes `git add -A` (tracked changes and untracked, not ignored
//! files) and `git write-tree` stores it. Later the same is done for the current state and the
//! two trees are compared, so only files that changed after the snapshot show up, including
//! ones committed in between, and files that were already dirty at the start only when they
//! changed again. The left side of a diff is `<tree>:<path>`, the exact content at the start.
//!
//! The trees are unreferenced objects in the repository; `git gc` may prune them after its
//! expiry time (two weeks by default), after which the comparison fails with a git error.

use crate::git::{self, Change};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// Tree object with the working state at `at`.
    pub tree: String,
    /// Unix time in milliseconds.
    pub at: u64,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Removes the temporary index file when dropped.
struct TempIndex(PathBuf);

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn git_with_index(root: &str, index: &Path, args: &[&str]) -> Result<String, String> {
    let out = git::command()
        .current_dir(root)
        .args(args)
        .env("GIT_INDEX_FILE", index)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Tree of the current working state (tracked and untracked, not ignored files) of `root`.
pub fn working_tree(root: &str) -> Result<String, String> {
    let index = git::git(root, &["rev-parse", "--git-path", "index"])?;
    let index = Path::new(root).join(index.trim());
    static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = TempIndex(std::env::temp_dir().join(format!("harbor-snapshot-{}-{n}.index", std::process::id())));
    // A copy keeps the stat data, so `git add -A` only hashes files that changed.
    if index.exists() {
        std::fs::copy(&index, &tmp.0).map_err(|e| format!("index: {e}"))?;
    }
    git_with_index(root, &tmp.0, &["add", "-A", "--", "."])?;
    Ok(git_with_index(root, &tmp.0, &["write-tree"])?.trim().to_string())
}

pub fn take(root: &str) -> Result<Snapshot, String> {
    Ok(Snapshot {
        tree: working_tree(root)?,
        at: now_ms(),
    })
}

/// Files that differ between the snapshot `tree` and the current working state (area `base`).
pub fn changes_since(root: &str, tree: &str) -> Result<Vec<Change>, String> {
    let now = working_tree(root)?;
    let out = git::git(root, &["diff-tree", "-r", "-M", "-z", "--name-status", tree, &now])?;
    Ok(git::parse_name_status(&out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path().to_str().unwrap().to_string();
        git::git(&r, &["init", "-q", "-b", "main"]).unwrap();
        for (k, v) in [("user.email", "t@example.com"), ("user.name", "T")] {
            git::git(&r, &["config", k, v]).unwrap();
        }
        (dir, r)
    }

    fn names(c: &[Change]) -> Vec<(String, String)> {
        let mut v: Vec<_> = c.iter().map(|c| (c.rel.clone(), c.code.clone())).collect();
        v.sort();
        v
    }

    #[test]
    fn only_changes_after_the_snapshot_count() {
        let (_d, r) = repo();
        let p = Path::new(&r);
        fs::write(p.join("a.txt"), "a").unwrap();
        fs::write(p.join("dirty.txt"), "1").unwrap();
        fs::write(p.join(".gitignore"), "ignored/\n").unwrap();
        git::git(&r, &["add", "-A"]).unwrap();
        git::git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        // Already changed before the session started.
        fs::write(p.join("dirty.txt"), "2").unwrap();
        fs::write(p.join("old-untracked.txt"), "u").unwrap();
        git::git(&r, &["add", "dirty.txt"]).unwrap();
        let index_before = fs::read(p.join(".git/index")).unwrap();

        let snap = take(&r).unwrap();
        assert_eq!(
            fs::read(p.join(".git/index")).unwrap(),
            index_before,
            "user index untouched"
        );
        assert!(changes_since(&r, &snap.tree).unwrap().is_empty());

        // During the session: edit, commit a new file, delete, ignored output.
        fs::write(p.join("a.txt"), "a2").unwrap();
        fs::write(p.join("new.txt"), "n").unwrap();
        git::git(&r, &["add", "new.txt"]).unwrap();
        git::git(&r, &["commit", "-q", "-m", "work"]).unwrap();
        fs::remove_file(p.join("old-untracked.txt")).unwrap();
        fs::create_dir(p.join("ignored")).unwrap();
        fs::write(p.join("ignored/out.bin"), "x").unwrap();

        let c = changes_since(&r, &snap.tree).unwrap();
        assert_eq!(
            names(&c),
            vec![
                ("a.txt".into(), "M".into()),
                ("new.txt".into(), "A".into()),
                ("old-untracked.txt".into(), "D".into()),
            ]
        );
        assert!(c.iter().all(|c| c.area == "base"));
        // The left side of the diff is the content at the snapshot.
        assert_eq!(git::show(&r, &snap.tree, "dirty.txt").unwrap().as_deref(), Some("2"));

        // A file dirty at the start counts once it changes again.
        fs::write(p.join("dirty.txt"), "3").unwrap();
        assert!(names(&changes_since(&r, &snap.tree).unwrap()).contains(&("dirty.txt".into(), "M".into())));
    }

    #[test]
    fn works_without_commits() {
        let (_d, r) = repo();
        let snap = take(&r).unwrap();
        fs::write(Path::new(&r).join("f.txt"), "x").unwrap();
        assert_eq!(
            names(&changes_since(&r, &snap.tree).unwrap()),
            vec![("f.txt".into(), "A".into())]
        );
    }
}
