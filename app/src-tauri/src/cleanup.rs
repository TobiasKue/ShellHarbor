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
//! Squash or rebase merges leave the branch tip outside the default branch. With a Gitea host
//! configured, such a worktree also counts when the branch's pull request is merged and the
//! local tip is contained in that pull request's head (`integrations/pulls.rs`); a gone
//! upstream alone is no proof that everything was merged.

use crate::git;
use serde::Serialize;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub branch: String,
    /// Commit the branch pointed to when checked.
    pub tip: String,
    /// Set when the branch counts as merged because its pull request on Gitea is merged.
    pub pull: Option<MergedPull>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergedPull {
    pub number: u64,
    pub url: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cleanup {
    /// Branch the worktrees were checked against; `None` when there is none.
    pub base: Option<String>,
    pub candidates: Vec<Candidate>,
    /// Why merged pull requests could not be checked (Gitea unreachable, …).
    pub forge_error: Option<String>,
}

/// Linked, clean worktrees with own history, split into merged (by git) and the rest.
pub struct Scan {
    pub base: Option<String>,
    pub merged: Vec<Candidate>,
    pub unmerged: Vec<Candidate>,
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

fn tip(repo: &str, branch: &str) -> Option<String> {
    git::git(repo, &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn scan(repo: &str) -> Result<Scan, String> {
    let base = git::worktree_defaults(repo).base;
    let Some(b) = base.clone() else {
        return Ok(Scan {
            base,
            merged: vec![],
            unmerged: vec![],
        });
    };
    let base_local = b.strip_prefix("origin/").unwrap_or(&b).to_string();
    let (mut merged, mut unmerged) = (vec![], vec![]);
    for w in git::worktrees(repo)? {
        if w.is_main || w.bare || w.locked || w.prunable || w.no_git {
            continue;
        }
        let Some(branch) = w.branch else { continue };
        if branch == base_local || !has_own_history(repo, &branch) || !is_clean(&w.path) {
            continue;
        }
        let Some(tip) = tip(repo, &branch) else { continue };
        let c = Candidate {
            path: w.path,
            branch,
            tip,
            pull: None,
        };
        if is_merged(repo, &c.branch, &b) {
            merged.push(c);
        } else {
            unmerged.push(c);
        }
    }
    Ok(Scan { base, merged, unmerged })
}

/// Is `tip` the merged pull request's head or an ancestor of it? Then nothing on the branch is
/// missing from what was merged. An unknown head commit counts as no.
pub fn contained_in(repo: &str, tip: &str, head: &str) -> bool {
    if head.is_empty() {
        return false;
    }
    tip == head || git::git(repo, &["merge-base", "--is-ancestor", "--end-of-options", tip, head]).is_ok()
}

/// `git branch -d`: git itself refuses branches that are not merged. A branch merged through a
/// pull request (squash or rebase) is deleted with `-D`, but only while it still points to
/// `tip_checked`, the commit checked against the merged pull request.
pub fn delete_branch(repo: &str, branch: &str, tip_checked: Option<&str>) -> Result<(), String> {
    match tip_checked {
        None => git::git(repo, &["branch", "-d", "--", branch]).map(|_| ()),
        Some(t) => {
            if tip(repo, branch).as_deref() != Some(t) {
                return Err("The branch has new commits since the check".into());
            }
            git::git(repo, &["branch", "-D", "--", branch]).map(|_| ())
        }
    }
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

        let c = scan(r).unwrap();
        assert_eq!(c.base.as_deref(), Some("main"));
        // git reports canonical paths (/private/var on macOS); compare canonicalized.
        let canon = |p: &str| fs::canonicalize(p).unwrap();
        assert_eq!(c.merged.len(), 1);
        assert_eq!(c.merged[0].branch, "merged");
        assert_eq!(canon(&c.merged[0].path), canon(&merged));
        assert!(c.merged[0].pull.is_none());
        // Clean, committed on, not merged: left for the pull request check.
        assert_eq!(
            c.unmerged.iter().map(|c| c.branch.as_str()).collect::<Vec<_>>(),
            vec!["unmerged"]
        );

        // Removal as the app does it, then the branch: -d refuses unmerged ones.
        git::remove_worktree(r, &merged, false).unwrap();
        delete_branch(r, "merged", None).unwrap();
        git::remove_worktree(r, &unmerged, false).unwrap();
        assert!(delete_branch(r, "unmerged", None).is_err());
        let left = git::branches(r).unwrap();
        assert!(!left.iter().any(|b| b.name == "merged"));
        assert!(left.iter().any(|b| b.name == "unmerged"));
    }

    #[test]
    fn squash_merged_branches_go_only_with_their_checked_tip() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let r = repo.to_str().unwrap();
        git::git(r, &["init", "-q", "-b", "main"]).unwrap();
        for (k, v) in [("user.email", "t@example.com"), ("user.name", "T")] {
            git::git(r, &["config", k, v]).unwrap();
        }
        commit(r, "a.txt", "init");
        let p = git::suggest_path(r, "squashed");
        git::add_worktree(r, &p, "squashed", true, Some("main")).unwrap();
        commit(&p, "b.txt", "one");
        commit(&p, "c.txt", "two");
        git::git(r, &["merge", "-q", "--squash", "squashed"]).unwrap();
        git::git(r, &["commit", "-q", "-m", "Squashed"]).unwrap();

        // Not merged for git; the pull request head is the branch tip.
        let s = scan(r).unwrap();
        assert!(s.merged.is_empty());
        let c = &s.unmerged[0];
        assert!(contained_in(r, &c.tip, &c.tip));
        let first = git::git(r, &["rev-parse", "squashed~1"]).unwrap().trim().to_string();
        // A tip older than the merged head is contained; a newer one is not.
        assert!(contained_in(r, &first, &c.tip));
        assert!(!contained_in(r, &c.tip, &first));
        assert!(!contained_in(r, &c.tip, "0000000000000000000000000000000000000000"));
        assert!(!contained_in(r, &c.tip, ""));

        git::remove_worktree(r, &p, false).unwrap();
        assert!(delete_branch(r, "squashed", None).is_err());
        assert!(delete_branch(r, "squashed", Some(&first)).is_err());
        delete_branch(r, "squashed", Some(&c.tip)).unwrap();
        assert!(!git::branches(r).unwrap().iter().any(|b| b.name == "squashed"));
    }
}
