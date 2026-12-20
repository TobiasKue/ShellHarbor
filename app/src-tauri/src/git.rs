//! Git worktree and status queries through the `git` CLI.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "macos")]
pub fn git_bin() -> &'static str {
    // GUI apps get a minimal PATH; prefer Homebrew's git when present.
    for p in ["/opt/homebrew/bin/git", "/usr/local/bin/git"] {
        if Path::new(p).exists() {
            return p;
        }
    }
    "/usr/bin/git"
}

/// Linux and Windows: desktop sessions pass the user's PATH on to apps, so plain `git` is
/// found there (on Windows `git.exe` of Git for Windows).
#[cfg(not(target_os = "macos"))]
pub fn git_bin() -> &'static str {
    "git"
}

/// A `git` command. On Windows without a console window: the app is a GUI process, and every
/// console program it starts would otherwise flash one.
pub fn command() -> Command {
    let cmd = Command::new(git_bin());
    #[cfg(windows)]
    let cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    };
    cmd
}

pub fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = command()
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            err
        })
    }
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    /// Short branch name, `None` when detached.
    pub branch: Option<String>,
    pub is_main: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
    /// The project is a plain folder without git.
    pub no_git: bool,
}

pub fn parse_worktrees(porcelain: &str) -> Vec<Worktree> {
    let mut list = Vec::new();
    let mut cur: Option<Worktree> = None;
    for line in porcelain.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            list.extend(cur.take());
            cur = Some(Worktree {
                path: path.to_string(),
                is_main: list.is_empty(),
                ..Default::default()
            });
            continue;
        }
        let Some(wt) = cur.as_mut() else { continue };
        if let Some(h) = line.strip_prefix("HEAD ") {
            wt.head = Some(h.to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            wt.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
        } else if line == "bare" {
            wt.bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            wt.locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            wt.prunable = true;
        }
    }
    list.extend(cur);
    list
}

pub fn is_git(dir: &str) -> bool {
    git(dir, &["rev-parse", "--git-dir"]).is_ok()
}

pub fn worktrees(dir: &str) -> Result<Vec<Worktree>, String> {
    if !is_git(dir) {
        return Ok(vec![Worktree {
            path: dir.to_string(),
            is_main: true,
            no_git: true,
            ..Default::default()
        }]);
    }
    Ok(parse_worktrees(&git(dir, &["worktree", "list", "--porcelain"])?)
        .into_iter()
        .filter(|w| !w.bare)
        .collect())
}

/// Path of the main worktree, used as the project's identity.
pub fn main_worktree(dir: &str) -> Result<String, String> {
    if !is_git(dir) {
        return Ok(dir.to_string());
    }
    let list = parse_worktrees(&git(dir, &["worktree", "list", "--porcelain"])?);
    Ok(list.first().map(|w| w.path.clone()).unwrap_or_else(|| dir.to_string()))
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed: u32,
    pub untracked: u32,
    pub conflicted: u32,
}

pub fn parse_status(porcelain_v2: &str) -> Status {
    let mut s = Status::default();
    for line in porcelain_v2.lines() {
        if let Some(h) = line.strip_prefix("# branch.head ") {
            s.branch = (h != "(detached)").then(|| h.to_string());
        } else if let Some(u) = line.strip_prefix("# branch.upstream ") {
            s.upstream = Some(u.to_string());
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    s.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    s.behind = n.parse().unwrap_or(0);
                }
            }
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            s.changed += 1;
        } else if line.starts_with("u ") {
            s.conflicted += 1;
        } else if line.starts_with("? ") {
            s.untracked += 1;
        }
    }
    s
}

pub fn status(dir: &str) -> Result<Status, String> {
    Ok(parse_status(&git(dir, &["status", "--porcelain=v2", "--branch"])?))
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// Name to show and to pass to git, e.g. `main` or `origin/feat`.
    pub name: String,
    /// Name without the remote, e.g. `feat`; equals `name` for local branches.
    pub local_name: String,
    pub remote: bool,
}

pub fn parse_branches(refs: &str) -> Vec<Branch> {
    refs.lines()
        .filter(|l| !l.is_empty() && !l.ends_with("/HEAD"))
        .filter_map(|l| {
            if let Some(n) = l.strip_prefix("refs/heads/") {
                Some(Branch {
                    name: n.into(),
                    local_name: n.into(),
                    remote: false,
                })
            } else {
                let n = l.strip_prefix("refs/remotes/")?;
                let local = n.split_once('/').map(|(_, b)| b).unwrap_or(n);
                Some(Branch {
                    name: n.into(),
                    local_name: local.into(),
                    remote: true,
                })
            }
        })
        .collect()
}

pub fn branches(dir: &str) -> Result<Vec<Branch>, String> {
    let out = git(
        dir,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "--sort=-committerdate",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    Ok(parse_branches(&out))
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDefaults {
    /// Branch new worktrees start from: the remote's default branch, else main/master/develop, else HEAD's branch.
    pub base: Option<String>,
    /// `git worktree add` needs at least one commit.
    pub has_commits: bool,
    /// `<parent>/<repo>.worktrees`
    pub folder: String,
}

pub fn worktree_defaults(repo: &str) -> WorktreeDefaults {
    let has_commits = git(repo, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok();
    let exists = |r: &str| git(repo, &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")]).is_ok();
    let base = git(repo, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        // Prefer the local twin of origin's default branch.
        .map(|r| {
            r.strip_prefix("origin/")
                .filter(|l| exists(l))
                .map(str::to_string)
                .unwrap_or(r)
        })
        .or_else(|| {
            ["main", "master", "develop"]
                .iter()
                .find(|b| exists(b))
                .map(|b| b.to_string())
        })
        .or_else(|| {
            git(repo, &["symbolic-ref", "-q", "--short", "HEAD"])
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && has_commits)
        });
    let folder = suggest_path(repo, "");
    WorktreeDefaults {
        base,
        has_commits,
        folder: folder.trim_end_matches('/').to_string(),
    }
}

/// `<parent>/<repo>.worktrees/<branch with / replaced>`.
pub fn suggest_path(main: &str, branch: &str) -> String {
    let main = PathBuf::from(main);
    let name = main
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "repo".into());
    let parent = main.parent().map(Path::to_path_buf).unwrap_or_default();
    let leaf: String = branch
        .chars()
        .map(|c| if c == '/' || c.is_whitespace() { '-' } else { c })
        .collect();
    let folder = crate::files::join_slash(&parent.to_string_lossy(), &format!("{name}.worktrees"));
    crate::files::join_slash(&folder, &leaf)
}

#[cfg(test)]
mod default_tests {
    use super::*;

    #[test]
    fn defaults_prefer_main_and_report_missing_commits() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path().to_str().unwrap();
        git(r, &["init", "-q", "-b", "trunk"]).unwrap();
        let d = worktree_defaults(r);
        assert!(!d.has_commits);
        assert_eq!(d.base, None);
        assert!(d.folder.ends_with(".worktrees"));
        for (k, v) in [("user.email", "t@example.com"), ("user.name", "T")] {
            git(r, &["config", k, v]).unwrap();
        }
        git(r, &["commit", "-q", "--allow-empty", "-m", "x"]).unwrap();
        assert_eq!(worktree_defaults(r).base.as_deref(), Some("trunk"));
        git(r, &["branch", "main"]).unwrap();
        let d = worktree_defaults(r);
        assert!(d.has_commits);
        assert_eq!(d.base.as_deref(), Some("main"));
    }
}

pub fn add_worktree(repo: &str, path: &str, branch: &str, new_branch: bool, base: Option<&str>) -> Result<(), String> {
    // `--end-of-options`: a path or ref starting with `-` is never read as an option.
    let mut args = vec!["worktree", "add"];
    if new_branch {
        args.extend(["-b", branch, "--end-of-options", path]);
        if let Some(b) = base.filter(|b| !b.is_empty()) {
            args.push(b);
        }
    } else {
        args.extend(["--end-of-options", path, branch]);
    }
    git(repo, &args).map(|_| ())
}

pub fn remove_worktree(repo: &str, path: &str, force: bool) -> Result<(), String> {
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(path);
    git(repo, &args).map(|_| ())
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// Path relative to the worktree root.
    pub rel: String,
    /// Path before a rename.
    pub orig: Option<String>,
    /// `M`, `A`, `D`, `R`, `C`, `T`, `U` or `?`.
    pub code: String,
    /// `staged`, `unstaged`, `untracked`, `conflict` or `base` (compared with a branch).
    pub area: String,
}

/// Parses `git status --porcelain=v1 -z` into one entry per area a file appears in.
pub fn parse_changes(out: &str) -> Vec<Change> {
    let mut list = Vec::new();
    let mut parts = out.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        let (xy, file) = rec.split_at(3);
        let (x, y) = (xy.as_bytes()[0] as char, xy.as_bytes()[1] as char);
        let orig = if x == 'R' || x == 'C' {
            parts.next().map(str::to_string)
        } else {
            None
        };
        let rel = file.to_string();
        let conflict = x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D');
        if conflict {
            list.push(Change {
                rel,
                orig,
                code: "U".into(),
                area: "conflict".into(),
            });
        } else if x == '?' {
            list.push(Change {
                rel,
                orig,
                code: "?".into(),
                area: "untracked".into(),
            });
        } else {
            if x != ' ' && x != '!' {
                list.push(Change {
                    rel: rel.clone(),
                    orig: orig.clone(),
                    code: x.to_string(),
                    area: "staged".into(),
                });
            }
            if y != ' ' && y != '!' {
                list.push(Change {
                    rel,
                    orig: None,
                    code: y.to_string(),
                    area: "unstaged".into(),
                });
            }
        }
    }
    list
}

/// `git diff --name-status -z` output (status, path[, path]) into changes of area `base`.
pub fn parse_name_status(out: &str) -> Vec<Change> {
    let mut list = Vec::new();
    let mut parts = out.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = parts.next() {
        let code = st.chars().next().unwrap_or('M');
        let Some(first) = parts.next() else { break };
        let (rel, orig) = if code == 'R' || code == 'C' {
            let Some(second) = parts.next() else { break };
            (second.to_string(), Some(first.to_string()))
        } else {
            (first.to_string(), None)
        };
        list.push(Change {
            rel,
            orig,
            code: code.to_string(),
            area: "base".into(),
        });
    }
    list
}

/// Working changes, or with `base` everything that differs from the merge base
/// with that branch (committed, staged, unstaged and untracked).
pub fn changes(root: &str, base: Option<&str>) -> Result<(Vec<Change>, Option<String>), String> {
    match base.filter(|b| !b.is_empty()) {
        None => Ok((
            parse_changes(&git(
                root,
                &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            )?),
            None,
        )),
        Some(b) => {
            let mb = git(root, &["merge-base", "--end-of-options", b, "HEAD"])?
                .trim()
                .to_string();
            let mut list = parse_name_status(&git(root, &["diff", "--name-status", "-z", "-M", &mb])?);
            let untracked = git(root, &["ls-files", "-z", "--others", "--exclude-standard"])?;
            list.extend(untracked.split('\0').filter(|s| !s.is_empty()).map(|f| Change {
                rel: f.into(),
                orig: None,
                code: "?".into(),
                area: "base".into(),
            }));
            Ok((list, Some(mb)))
        }
    }
}

/// Content of `rel` at `rev` (`HEAD`, a commit, `:` for the index, `:1`/`:2`/`:3` for
/// conflict stages). `None` if the file does not exist there.
pub fn show(root: &str, rev: &str, rel: &str) -> Result<Option<String>, String> {
    let spec = if rev == ":" {
        format!(":{rel}")
    } else {
        format!("{rev}:{rel}")
    };
    let out = command()
        .current_dir(root)
        .args(["show", "--end-of-options", &spec])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&out.stdout).into_owned()))
}

pub fn stage(root: &str, rels: &[String]) -> Result<(), String> {
    let mut args = vec!["add", "--"];
    args.extend(rels.iter().map(String::as_str));
    git(root, &args).map(|_| ())
}

pub fn unstage(root: &str, rels: &[String]) -> Result<(), String> {
    let mut args = vec!["reset", "-q", "--"];
    args.extend(rels.iter().map(String::as_str));
    git(root, &args).map(|_| ())
}

/// Throws away unstaged changes of tracked files (worktree ← index).
pub fn discard(root: &str, rels: &[String]) -> Result<(), String> {
    let mut args = vec!["checkout", "--"];
    args.extend(rels.iter().map(String::as_str));
    git(root, &args).map(|_| ())
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub rel: String,
    pub line: u32,
    pub column: u32,
    pub text: String,
}

pub const MAX_HITS: usize = 2000;

/// `git grep -z --column` output into hits; stops at `MAX_HITS`.
pub fn parse_grep(out: &str) -> Vec<Hit> {
    out.lines()
        .filter_map(|l| {
            let mut p = l.splitn(4, '\0');
            let rel = p.next()?.to_string();
            let line = p.next()?.parse().ok()?;
            let column = p.next()?.parse().ok()?;
            let text: String = p.next()?.chars().take(400).collect();
            Some(Hit {
                rel,
                line,
                column,
                text,
            })
        })
        .take(MAX_HITS)
        .collect()
}

/// Git-ignored files that do not sit in an ignored folder, such as `appsettings.json` or
/// `.env`: wanted in search, unlike build output and dependencies, which git ignores as
/// whole folders (`bin/`, `node_modules/`).
pub fn ignored_files(root: &str) -> Vec<String> {
    let Ok(out) = git(
        root,
        &[
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ],
    ) else {
        return vec![];
    };
    out.split('\0')
        .filter(|p| !p.is_empty() && !p.ends_with('/'))
        .filter(|p| p.rsplit('/').next() != Some(".DS_Store"))
        .map(str::to_string)
        .collect()
}

/// Searches tracked and untracked text files, ignored ones outside ignored folders included.
pub fn search(root: &str, query: &str, regex: bool, case_sensitive: bool) -> Result<Vec<Hit>, String> {
    if query.is_empty() {
        return Ok(vec![]);
    }
    let mut hits = grep(root, query, regex, case_sensitive, &["--untracked"])?;
    let ignored = ignored_files(root);
    if !ignored.is_empty() && hits.len() < MAX_HITS {
        let mut extra = vec!["--no-index", "--"];
        extra.extend(ignored.iter().map(String::as_str));
        // Best effort: these files must not make the whole search fail.
        hits.extend(grep(root, query, regex, case_sensitive, &extra).unwrap_or_default());
        hits.truncate(MAX_HITS);
    }
    Ok(hits)
}

fn grep(root: &str, query: &str, regex: bool, case_sensitive: bool, extra: &[&str]) -> Result<Vec<Hit>, String> {
    let mut args = vec!["grep", "-n", "-I", "--column", "-z", "--no-color", "--full-name"];
    args.push(if regex { "-E" } else { "-F" });
    if !case_sensitive {
        args.push("-i");
    }
    args.extend(["-e", query]);
    // Options before the `--` that may start `extra`.
    args.extend(extra);
    let out = command()
        .current_dir(root)
        .args(&args)
        .output()
        .map_err(|e| e.to_string())?;
    // Exit code 1 means "no match".
    match out.status.code() {
        Some(0) => Ok(parse_grep(&String::from_utf8_lossy(&out.stdout))),
        Some(1) => Ok(vec![]),
        _ => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
    }
}

/// Commits the index; returns the short hash.
pub fn commit(root: &str, message: &str) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("Commit message is missing".into());
    }
    git(root, &["commit", "-q", "-m", message])?;
    Ok(git(root, &["rev-parse", "--short", "HEAD"])?.trim().to_string())
}

/// Short name of the checked out branch; `None` when detached.
pub fn current_branch(dir: &str) -> Option<String> {
    git(dir, &["symbolic-ref", "-q", "--short", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// `git push -u origin <branch>`: the branch under the same name, tracked afterwards.
pub fn push_upstream(dir: &str, branch: &str) -> Result<(), String> {
    let spec = format!("refs/heads/{branch}:refs/heads/{branch}");
    git(dir, &["push", "-u", "--end-of-options", "origin", &spec]).map(|_| ())
}

/// Subjects of the commits on HEAD since it forked from `base` (oldest first, merges left out,
/// at most `limit`). `base` is tried as `origin/<base>` first, then as given.
pub fn subjects_since(dir: &str, base: &str, limit: usize) -> Vec<String> {
    let fork = [format!("origin/{base}"), base.to_string()].into_iter().find_map(|b| {
        git(dir, &["merge-base", "--end-of-options", &b, "HEAD"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let Some(fork) = fork else {
        return vec![];
    };
    let range = format!("{fork}..HEAD");
    let mut out: Vec<String> = git(dir, &["log", "--no-merges", "--format=%s", "--end-of-options", &range])
        .map(|s| s.lines().map(str::to_string).filter(|l| !l.is_empty()).collect())
        .unwrap_or_default();
    out.truncate(limit);
    out.reverse();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_worktree_list() {
        let p = "worktree /r/main\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/wt/feat\nHEAD def\nbranch refs/heads/feat/x\nlocked\n\nworktree /r/wt/det\nHEAD 123\ndetached\nprunable gitdir file points to non-existent location\n";
        let l = parse_worktrees(p);
        assert_eq!(l.len(), 3);
        assert!(l[0].is_main && l[0].branch.as_deref() == Some("main"));
        assert!(!l[1].is_main && l[1].locked && l[1].branch.as_deref() == Some("feat/x"));
        assert!(l[2].branch.is_none() && l[2].prunable);
    }

    #[test]
    fn parses_status() {
        let p = "# branch.oid abc\n# branch.head feat\n# branch.upstream origin/feat\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b f1\n2 R. N... 100644 100644 100644 a b R100 f2\tf3\nu UU N... 1 2 3 4 a b c f4\n? new\n";
        let s = parse_status(p);
        assert_eq!(
            (s.ahead, s.behind, s.changed, s.conflicted, s.untracked),
            (2, 1, 2, 1, 1)
        );
        assert_eq!(s.branch.as_deref(), Some("feat"));
    }

    #[test]
    fn parses_branches() {
        let b = parse_branches("refs/heads/main\nrefs/remotes/origin/HEAD\nrefs/remotes/origin/feat/x\n");
        assert_eq!(b.len(), 2);
        assert_eq!(
            (b[1].name.as_str(), b[1].local_name.as_str(), b[1].remote),
            ("origin/feat/x", "feat/x", true)
        );
    }

    #[test]
    fn parses_changes_per_area() {
        let c = parse_changes("MM a.rs\0R  new.rs\0old.rs\0?? n.txt\0UU c.rs\0 D gone.rs\0");
        let v: Vec<_> = c
            .iter()
            .map(|c| (c.rel.as_str(), c.code.as_str(), c.area.as_str()))
            .collect();
        assert_eq!(
            v,
            vec![
                ("a.rs", "M", "staged"),
                ("a.rs", "M", "unstaged"),
                ("new.rs", "R", "staged"),
                ("n.txt", "?", "untracked"),
                ("c.rs", "U", "conflict"),
                ("gone.rs", "D", "unstaged"),
            ]
        );
        assert_eq!(c[2].orig.as_deref(), Some("old.rs"));
    }

    #[test]
    fn parses_name_status_with_renames() {
        let c = parse_name_status("M\0a.rs\0R087\0old.rs\0new.rs\0A\0b.rs\0");
        assert_eq!(c.len(), 3);
        assert_eq!(
            (c[1].rel.as_str(), c[1].orig.as_deref(), c[1].code.as_str()),
            ("new.rs", Some("old.rs"), "R")
        );
    }

    #[test]
    fn suggests_sibling_folder() {
        assert_eq!(suggest_path("/p/App", "feat/login x"), "/p/App.worktrees/feat-login-x");
        // git prints Windows paths with `/`; the suggestion keeps that separator.
        assert_eq!(suggest_path("C:/p/App", "fix"), "C:/p/App.worktrees/fix");
    }

    #[test]
    fn worktree_add_and_remove_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let r = repo.to_str().unwrap();
        git(r, &["init", "-q", "-b", "main"]).unwrap();
        git(
            r,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
        )
        .unwrap();
        let wt = suggest_path(r, "feat/a");
        add_worktree(r, &wt, "feat/a", true, Some("main")).unwrap();
        let list = worktrees(r).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[1].branch.as_deref(), Some("feat/a"));
        assert_eq!(main_worktree(&wt).unwrap(), list[0].path);
        // Branch comparison and file contents at revisions.
        std::fs::write(PathBuf::from(&wt).join("f.txt"), "new").unwrap();
        let (c, mb) = changes(&wt, Some("main")).unwrap();
        assert!(mb.is_some());
        assert_eq!(c.iter().map(|c| c.rel.as_str()).collect::<Vec<_>>(), vec!["f.txt"]);
        stage(&wt, &["f.txt".into()]).unwrap();
        assert_eq!(show(&wt, ":", "f.txt").unwrap().as_deref(), Some("new"));
        assert_eq!(show(&wt, "HEAD", "f.txt").unwrap(), None);
        // A ref that looks like an option stays a ref (and does not exist).
        let out = dir.path().join("out.txt");
        let opt = format!("--output={}", out.display());
        assert_eq!(show(&wt, &opt, "f.txt").unwrap(), None);
        assert!(changes(&wt, Some(&opt)).is_err());
        // Without `--end-of-options`, `git show` would write "out.txt:f.txt" next to the repo.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        let hits = search(&wt, "NEW", false, false).unwrap();
        assert_eq!(
            hits,
            vec![Hit {
                rel: "f.txt".into(),
                line: 1,
                column: 1,
                text: "new".into()
            }]
        );
        assert!(search(&wt, "nichtda", false, true).unwrap().is_empty());
        unstage(&wt, &["f.txt".into()]).unwrap();
        assert_eq!(changes(&wt, None).unwrap().0[0].area, "untracked");
        remove_worktree(r, &wt, true).unwrap();
        assert_eq!(worktrees(r).unwrap().len(), 1);
    }

    #[test]
    fn pushes_a_branch_upstream_and_lists_its_subjects() {
        let dir = tempfile::tempdir().unwrap();
        let origin = dir.path().join("origin.git");
        let repo = dir.path().join("repo");
        let (o, r) = (origin.to_str().unwrap(), repo.to_str().unwrap());
        std::fs::create_dir(&origin).unwrap();
        std::fs::create_dir(&repo).unwrap();
        git(o, &["init", "-q", "--bare", "-b", "main"]).unwrap();
        git(r, &["init", "-q", "-b", "main"]).unwrap();
        for (k, v) in [("user.email", "t@example.com"), ("user.name", "T")] {
            git(r, &["config", k, v]).unwrap();
        }
        git(r, &["remote", "add", "origin", o]).unwrap();
        let commit = |msg: &str| git(r, &["commit", "-q", "--allow-empty", "-m", msg]).unwrap();
        commit("init");
        git(r, &["push", "-q", "origin", "main"]).unwrap();
        git(r, &["switch", "-q", "-c", "feature/x"]).unwrap();
        commit("First step");
        commit("Second step");
        assert_eq!(current_branch(r).as_deref(), Some("feature/x"));
        assert_eq!(subjects_since(r, "main", 10), vec!["First step", "Second step"]);
        assert_eq!(subjects_since(r, "main", 1), vec!["Second step"]);
        assert!(subjects_since(r, "no-such-base", 10).is_empty());

        push_upstream(r, "feature/x").unwrap();
        assert_eq!(
            git(r, &["rev-parse", "--abbrev-ref", "feature/x@{upstream}"])
                .unwrap()
                .trim(),
            "origin/feature/x"
        );
        assert!(git(o, &["rev-parse", "--verify", "-q", "refs/heads/feature/x"]).is_ok());
        git(r, &["switch", "-q", "--detach"]).unwrap();
        assert_eq!(current_branch(r), None);
    }
}
