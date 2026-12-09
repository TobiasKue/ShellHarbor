//! Finds worktrees that can go: merged into the default branch and without local changes.
//!
//! Deliberately conservative, so nothing unmerged is lost:
//! * only linked worktrees on a branch (not the main one, not detached, locked, prunable or
//!   on the default branch itself),
//! * no tracked changes and no untracked (not ignored) files,
//! * the branch tip is contained in the default branch (`git merge-base --is-ancestor`, the
//!   same test as `git branch --merged`),
//! * the branch was committed on at least once (more than its creation in the reflog); a fresh
//!   branch also points into the default branch but holds work that has not started yet.
//!
//! Squash or rebase merges leave the branch tip outside the default branch and are not
//! detected; a gone upstream alone is no proof that everything was merged.

use crate::git;
use serde::Serialize;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub branch: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cleanup {
    /// Branch the worktrees were checked against; `None` when there is none.
    pub base: Option<String>,
    pub candidates: Vec<Candidate>,
}

fn is_clean(path: &str) -> bool {
    git::git(path, &["status", "--porcelain=v1", "--untracked-files=normal"]).is_ok_and(|s| s.trim().is_empty())
}

fn is_merged(repo: &str, branch: &str, base: &str) -> bool {
    let tip = format!("refs/heads/{branch}");
    git::git(repo, &["merge-base", "--is-ancestor", &tip, base]).is_ok()
}

/// More than the creation entry in the branch's reflog: someone committed on it.
fn has_own_history(repo: &str, branch: &str) -> bool {
    git::git(
        repo,
        &["reflog", "show", "--format=%H", &format!("refs/heads/{branch}"), "--"],
    )
    .is_ok_and(|s| s.lines().filter(|l| !l.is_empty()).count() > 1)
}

pub fn merged_worktrees(repo: &str) -> Result<Cleanup, String> {
    let base = git::worktree_defaults(repo).base;
    let Some(b) = base.clone() else {
        return Ok(Cleanup {
            base,
            candidates: vec![],
        });
    };
    let base_local = b.strip_prefix("origin/").unwrap_or(&b).to_string();
    let candidates = git::worktrees(repo)?
        .into_iter()
        .filter(|w| !w.is_main && !w.bare && !w.locked && !w.prunable && !w.no_git)
        .filter_map(|w| {
            let branch = w.branch?;
            (branch != base_local
                && is_merged(repo, &branch, &b)
                && has_own_history(repo, &branch)
                && is_clean(&w.path))
            .then_some(Candidate { path: w.path, branch })
        })
        .collect();
    Ok(Cleanup { base, candidates })
}

/// `git branch -d`: git itself refuses branches that are not merged.
pub fn delete_branch(repo: &str, branch: &str) -> Result<(), String> {
    git::git(repo, &["branch", "-d", "--", branch]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn commit(dir: &str, file: &str, msg: &str) {
        fs::write(Path::new(dir).join(file), msg).unwrap();
        git::git(dir, &["add", "-A"]).unwrap();
        git::git(dir, &["commit", "-q", "-m", msg]).unwrap();
    }

    #[test]
    fn lists_only_clean_merged_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let r = repo.to_str().unwrap();
        git::git(r, &["init", "-q", "-b", "main"]).unwrap();
        for (k, v) in [("user.email", "t@example.com"), ("user.name", "T")] {
            git::git(r, &["config", k, v]).unwrap();
        }
        commit(r, "a.txt", "init");
        let wt = |name: &str| {
            let p = git::suggest_path(r, name);
            git::add_worktree(r, &p, name, true, Some("main")).unwrap();
            p
        };
        let merged = wt("merged");
        let unmerged = wt("unmerged");
        let dirty = wt("dirty");
        let untracked = wt("untracked");
        // Never committed on: points into main, but is not merged work.
        wt("fresh");
        let locked = wt("locked");
        for p in [&merged, &unmerged, &dirty, &untracked, &locked] {
            commit(
                p,
                &format!("{}.txt", Path::new(p).file_name().unwrap().to_string_lossy()),
                "work",
            );
        }
        for b in ["merged", "dirty", "untracked", "locked"] {
            git::git(r, &["merge", "-q", "--no-ff", "-m", "merge", b]).unwrap();
        }
        fs::write(Path::new(&dirty).join("a.txt"), "changed").unwrap();
        fs::write(Path::new(&untracked).join("new.txt"), "new").unwrap();
        git::git(r, &["worktree", "lock", &locked]).unwrap();

        let c = merged_worktrees(r).unwrap();
        assert_eq!(c.base.as_deref(), Some("main"));
        // git reports canonical paths (/private/var on macOS); compare canonicalized.
        let canon = |p: &str| fs::canonicalize(p).unwrap();
        assert_eq!(c.candidates.len(), 1);
        assert_eq!(c.candidates[0].branch, "merged");
        assert_eq!(canon(&c.candidates[0].path), canon(&merged));

        // Removal as the app does it, then the branch: -d refuses unmerged ones.
        git::remove_worktree(r, &merged, false).unwrap();
        delete_branch(r, "merged").unwrap();
        git::remove_worktree(r, &unmerged, false).unwrap();
        assert!(delete_branch(r, "unmerged").is_err());
        let left = git::branches(r).unwrap();
        assert!(!left.iter().any(|b| b.name == "merged"));
        assert!(left.iter().any(|b| b.name == "unmerged"));
    }
}
