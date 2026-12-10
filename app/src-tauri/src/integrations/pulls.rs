//! Gitea pull requests beyond the sidebar line: creating one for a worktree's branch (the only
//! write, always after the user confirmed it), its review comments for the Review tab, and
//! merged pull requests for the clean-up of worktrees. Requests go only to configured hosts.

use super::gitea::{self, ApiPull, ApiUser};
use super::remote::{self, RepoRef};
use super::{blocking, Integrations, R};
use crate::{cleanup, git};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

/// Most commit subjects offered for a new pull request's description.
const MAX_SUBJECTS: usize = 50;
/// Pages of 50 pulls searched for merged pull requests of the clean-up candidates.
const CLEANUP_PAGES: u32 = 2;

// ---------- API shapes ----------

#[derive(Deserialize, Debug)]
struct ApiRepoInfo {
    #[serde(default)]
    default_branch: String,
}

#[derive(Deserialize, Debug)]
pub(super) struct ApiReviewFull {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    state: String,
    #[serde(default)]
    comments_count: u32,
}

#[derive(Deserialize, Debug)]
pub(super) struct ApiReviewComment {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    body: String,
    #[serde(default)]
    user: Option<ApiUser>,
    #[serde(default)]
    resolver: Option<ApiUser>,
    #[serde(default)]
    path: String,
    #[serde(default)]
    commit_id: String,
    #[serde(default)]
    diff_hunk: String,
    /// Line in the new file (0: the comment is on the old side).
    #[serde(default)]
    position: u32,
    /// Line in the old file.
    #[serde(default)]
    original_position: u32,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    created_at: String,
}

/// Body of `POST /repos/{owner}/{repo}/pulls`.
#[derive(Serialize, Debug, PartialEq)]
pub struct CreatePull {
    pub head: String,
    pub base: String,
    pub title: String,
    pub body: String,
}

#[derive(Deserialize, Debug)]
struct ApiCreated {
    number: u64,
    #[serde(default)]
    html_url: String,
}

// ---------- what the UI gets ----------

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrPrepare {
    pub host: String,
    /// `owner/repo`.
    pub repo: String,
    pub branch: String,
    /// The repository's default branch on Gitea (else the local default).
    pub default_base: String,
    /// The base the subjects were collected against.
    pub base: String,
    /// Commit subjects since the merge base, oldest first.
    pub subjects: Vec<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CreatedPull {
    pub number: u64,
    pub url: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewComment {
    pub id: u64,
    pub path: String,
    pub line: u32,
    /// The comment is on a line of the old file (removed or changed).
    pub old_side: bool,
    pub body: String,
    pub author: String,
    pub created: String,
    /// Made on an older commit and the line no longer reads the same in the pull request's head.
    pub outdated: bool,
    pub resolved: bool,
    pub url: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullComments {
    pub number: u64,
    pub url: String,
    pub head_sha: String,
    pub comments: Vec<ReviewComment>,
}

// ---------- pure mapping ----------

fn is_wip(title: &str) -> bool {
    let t = title.trim_start().to_ascii_lowercase();
    ["wip:", "[wip]", "wip ", "draft:", "[draft]"]
        .iter()
        .any(|p| t.starts_with(p))
}

/// The request body for a new pull request. Gitea marks drafts by a "WIP:" title prefix (its
/// API has no draft flag), so `draft` adds one unless the title has it already.
pub fn create_payload(branch: &str, base: &str, title: &str, body: &str, draft: bool) -> R<CreatePull> {
    let (base, title) = (base.trim(), title.trim());
    if title.is_empty() {
        return Err("The title is missing".into());
    }
    if base.is_empty() {
        return Err("The base branch is missing".into());
    }
    if base == branch {
        return Err(format!("The branch {branch} cannot be merged into itself"));
    }
    let title = if draft && !is_wip(title) {
        format!("WIP: {title}")
    } else {
        title.to_string()
    };
    Ok(CreatePull {
        head: branch.to_string(),
        base: base.to_string(),
        title,
        body: body.trim_end().to_string(),
    })
}

/// The commented line as the diff hunk shows it (Gitea cuts the hunk at that line).
fn hunk_line(hunk: &str) -> Option<&str> {
    let last = hunk.lines().rev().find(|l| !l.is_empty())?;
    if last.starts_with("@@") {
        return None;
    }
    Some(last.get(1..).unwrap_or(""))
}

/// Outdated: made on another commit than the head and the line cannot be found unchanged at
/// the same place in the head (`head_line`). Old-side comments cannot be checked that way.
fn is_outdated(c: &ApiReviewComment, head_sha: &str, head_line: &mut impl FnMut(&str, u32) -> Option<String>) -> bool {
    if c.commit_id.is_empty() || c.commit_id == head_sha {
        return false;
    }
    if c.position == 0 {
        return true;
    }
    match (hunk_line(&c.diff_hunk), head_line(&c.path, c.position)) {
        (Some(was), Some(now)) => was.trim_end() != now.trim_end(),
        _ => true,
    }
}

/// Line comments of the submitted reviews, sorted by file, line and time. `head_line` reads a
/// line of a file in the pull request's head (1-based), if the commit is available.
pub(super) fn map_comments(
    batches: Vec<(ApiReviewFull, Vec<ApiReviewComment>)>,
    head_sha: &str,
    mut head_line: impl FnMut(&str, u32) -> Option<String>,
) -> Vec<ReviewComment> {
    let mut out: Vec<ReviewComment> = batches
        .into_iter()
        .filter(|(r, _)| r.state != "PENDING")
        .flat_map(|(_, list)| list)
        .filter(|c| !c.path.is_empty() && !c.body.trim().is_empty())
        .map(|c| {
            let outdated = is_outdated(&c, head_sha, &mut head_line);
            let old_side = c.position == 0;
            ReviewComment {
                id: c.id,
                line: if old_side { c.original_position } else { c.position },
                old_side,
                body: c.body.trim().to_string(),
                author: c.user.map(|u| u.login).unwrap_or_default(),
                created: c.created_at,
                outdated,
                resolved: c.resolver.is_some(),
                url: c.html_url,
                path: c.path,
            }
        })
        .collect();
    out.sort_by(|a, b| (&a.path, a.line, &a.created, a.id).cmp(&(&b.path, b.line, &b.created, b.id)));
    out
}

/// Branches whose pull request (the one the sidebar shows: an open one, else the most recently
/// updated) is merged, with its number, page and head commit.
pub(super) fn merged_pulls(
    pulls: &[ApiPull],
    repo: &RepoRef,
    branches: &[String],
) -> HashMap<String, (u64, String, String)> {
    branches
        .iter()
        .filter_map(|b| {
            let p = gitea::pick_pull(pulls.to_vec(), repo, b)?;
            p.merged.then(|| (b.clone(), (p.number, p.html_url, p.head.sha)))
        })
        .collect()
}

// ---------- worktree → host ----------

struct Target {
    base: String,
    repo: RepoRef,
    token: Option<String>,
}

impl Integrations {
    /// Host, repository and token for a worktree whose `origin` is on a configured host.
    fn target(&self, path: &str) -> R<Option<Target>> {
        let bases = self.gitea_bases();
        if bases.is_empty() {
            return Ok(None);
        }
        let Ok(url) = git::git(path, &["remote", "get-url", "origin"]) else {
            return Ok(None);
        };
        let Some((base, repo)) = remote::find_host(&bases, url.trim()) else {
            return Ok(None);
        };
        let token = self.token(base)?;
        Ok(Some(Target {
            base: base.to_string(),
            repo,
            token,
        }))
    }

    /// Forget cached sidebar answers of a worktree (after creating its pull request).
    fn forget(&self, path: &str) {
        self.cache.lock().unwrap().retain(|(p, _), _| p != path);
    }
}

fn repo_path(r: &RepoRef) -> String {
    format!("/repos/{}/{}", gitea::seg(&r.owner), gitea::seg(&r.repo))
}

fn no_host() -> String {
    "The worktree's origin is not on a configured Gitea host".into()
}

async fn default_branch(s: &Integrations, t: &Target) -> R<String> {
    let info: ApiRepoInfo = gitea::get(
        &s.client,
        gitea::api_url(&t.base, &repo_path(&t.repo))?,
        t.token.as_deref(),
    )
    .await?;
    Ok(info.default_branch)
}

// ---------- flows ----------

/// What the "create pull request" dialog starts from. `base`: the base chosen in the dialog;
/// `None` asks Gitea for the repository's default branch.
pub async fn prepare(s: Arc<Integrations>, worktree: String, base: Option<String>) -> R<PrPrepare> {
    let (target, branch, local_base) = {
        let (s, worktree) = (s.clone(), worktree.clone());
        blocking(move || {
            let target = s.target(&worktree)?.ok_or_else(no_host)?;
            let branch = git::current_branch(&worktree).ok_or("The worktree is not on a branch")?;
            let local = git::worktree_defaults(&worktree).base;
            Ok((target, branch, local))
        })
        .await?
    };
    let local_base = local_base
        .map(|b| b.strip_prefix("origin/").unwrap_or(&b).to_string())
        .unwrap_or_default();
    // Without a token public repositories still answer; a failure falls back to the local default.
    let default_base = default_branch(&s, &target)
        .await
        .ok()
        .filter(|b| !b.is_empty())
        .unwrap_or(local_base);
    let base = base
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty())
        .unwrap_or_else(|| default_base.clone());
    let subjects = {
        let (worktree, base) = (worktree.clone(), base.clone());
        blocking(move || Ok(git::subjects_since(&worktree, &base, MAX_SUBJECTS))).await?
    };
    Ok(PrPrepare {
        host: target.base,
        repo: format!("{}/{}", target.repo.owner, target.repo.repo),
        branch,
        default_base,
        base,
        subjects,
    })
}

/// Pushes the worktree's branch (`git push -u origin <branch>`) and opens a pull request for it
/// into `base`. Used by the dialog; meant to be reused by automations, which must also only
/// call it after the user agreed.
pub async fn create_pull_request(
    s: Arc<Integrations>,
    worktree: String,
    base: String,
    title: String,
    body: String,
    draft: bool,
) -> R<CreatedPull> {
    let (target, payload) = {
        let (s, worktree) = (s.clone(), worktree.clone());
        blocking(move || {
            let target = s.target(&worktree)?.ok_or_else(no_host)?;
            if target.token.is_none() {
                return Err(format!("No token stored for {}", target.base));
            }
            let branch = git::current_branch(&worktree).ok_or("The worktree is not on a branch")?;
            let payload = create_payload(&branch, &base, &title, &body, draft)?;
            git::push_upstream(&worktree, &branch).map_err(|e| format!("git push failed: {e}"))?;
            Ok((target, payload))
        })
        .await?
    };
    let url = gitea::api_url(&target.base, &format!("{}/pulls", repo_path(&target.repo)))?;
    let created: ApiCreated = gitea::post(&s.client, url, target.token.as_deref(), &payload).await?;
    s.forget(&worktree);
    Ok(CreatedPull {
        number: created.number,
        url: created.html_url,
    })
}

/// Line comments of the reviews of the worktree's pull request; `None` without a host or a
/// pull request. Read only.
pub async fn review_comments(s: Arc<Integrations>, worktree: String, branch: String) -> R<Option<PullComments>> {
    let target = {
        let (s, worktree) = (s.clone(), worktree.clone());
        blocking(move || s.target(&worktree)).await?
    };
    let Some(target) = target else { return Ok(None) };
    let token = target.token.as_deref();
    let r = repo_path(&target.repo);
    let mut url = gitea::api_url(&target.base, &format!("{r}/pulls"))?;
    url.query_pairs_mut()
        .append_pair("state", "all")
        .append_pair("sort", "recentupdate")
        .append_pair("limit", "50");
    let pulls: Vec<ApiPull> = gitea::get(&s.client, url, token).await?;
    let Some(pull) = gitea::pick_pull(pulls, &target.repo, &branch) else {
        return Ok(None);
    };
    let reviews: Vec<ApiReviewFull> = gitea::get(
        &s.client,
        gitea::api_url(&target.base, &format!("{r}/pulls/{}/reviews", pull.number))?,
        token,
    )
    .await?;
    let mut batches = vec![];
    for review in reviews
        .into_iter()
        .filter(|x| x.comments_count > 0 && x.state != "PENDING")
    {
        let url = gitea::api_url(
            &target.base,
            &format!("{r}/pulls/{}/reviews/{}/comments", pull.number, review.id),
        )?;
        let list: Vec<ApiReviewComment> = gitea::get(&s.client, url, token).await?;
        batches.push((review, list));
    }
    let head = pull.head.sha.clone();
    let comments = blocking(move || {
        // Files of the head commit, read once each (only if the commit is available locally).
        let mut files: HashMap<String, Option<Vec<String>>> = HashMap::new();
        let head_line = |path: &str, line: u32| {
            let lines = files.entry(path.to_string()).or_insert_with(|| {
                git::show(&worktree, &head, path)
                    .ok()
                    .flatten()
                    .map(|c| c.lines().map(str::to_string).collect())
            });
            lines.as_ref()?.get(line.checked_sub(1)? as usize).cloned()
        };
        Ok(map_comments(batches, &head, head_line))
    })
    .await?;
    Ok(Some(PullComments {
        number: pull.number,
        url: pull.html_url,
        head_sha: pull.head.sha,
        comments,
    }))
}

/// Worktrees that can go: merged by git, plus (with a Gitea host) those whose pull request is
/// merged and contains the local branch tip, which catches squash and rebase merges. If Gitea
/// cannot be asked, the git result stands and the reason is reported.
pub async fn merged_worktrees(s: Arc<Integrations>, repo: String) -> R<cleanup::Cleanup> {
    let (scan, target) = {
        let (s, repo) = (s.clone(), repo.clone());
        blocking(move || Ok((cleanup::scan(&repo)?, s.target(&repo).ok().flatten()))).await?
    };
    let mut out = cleanup::Cleanup {
        base: scan.base,
        candidates: scan.merged,
        forge_error: None,
    };
    let Some(target) = target.filter(|_| !scan.unmerged.is_empty()) else {
        return Ok(out);
    };
    let r = repo_path(&target.repo);
    let mut pulls: Vec<ApiPull> = vec![];
    for page in 1..=CLEANUP_PAGES {
        let mut url = gitea::api_url(&target.base, &format!("{r}/pulls"))?;
        url.query_pairs_mut()
            .append_pair("state", "all")
            .append_pair("sort", "recentupdate")
            .append_pair("limit", "50")
            .append_pair("page", &page.to_string());
        match gitea::get::<Vec<ApiPull>>(&s.client, url, target.token.as_deref()).await {
            Ok(list) => {
                let last = list.len() < 50;
                pulls.extend(list);
                if last {
                    break;
                }
            }
            Err(e) => {
                out.forge_error = Some(e);
                return Ok(out);
            }
        }
    }
    let branches: Vec<String> = scan.unmerged.iter().map(|c| c.branch.clone()).collect();
    let merged = merged_pulls(&pulls, &target.repo, &branches);
    let found = blocking(move || {
        Ok(scan
            .unmerged
            .into_iter()
            .filter_map(|mut c| {
                let (number, url, head) = merged.get(&c.branch)?;
                cleanup::contained_in(&repo, &c.tip, head).then(|| {
                    c.pull = Some(cleanup::MergedPull {
                        number: *number,
                        url: url.clone(),
                    });
                    c
                })
            })
            .collect::<Vec<_>>())
    })
    .await?;
    out.candidates.extend(found);
    Ok(out)
}

// ---------- commands ----------

pub mod commands {
    use super::super::{Shared, R};
    use super::{CreatedPull, PrPrepare, PullComments};

    #[tauri::command]
    pub async fn gitea_pr_prepare(s: Shared<'_>, worktree: String, base: Option<String>) -> R<PrPrepare> {
        super::prepare(s.inner().clone(), worktree, base).await
    }

    /// "Push and create pull request", confirmed by the user in the dialog.
    #[tauri::command]
    pub async fn create_pull_request(
        s: Shared<'_>,
        worktree: String,
        base: String,
        title: String,
        body: String,
        draft: bool,
    ) -> R<CreatedPull> {
        super::create_pull_request(s.inner().clone(), worktree, base, title, body, draft).await
    }

    #[tauri::command]
    pub async fn gitea_review_comments(s: Shared<'_>, worktree: String, branch: String) -> R<Option<PullComments>> {
        super::review_comments(s.inner().clone(), worktree, branch).await
    }

    /// Clean-up candidates: merged by git or through a merged pull request on Gitea.
    #[tauri::command]
    pub async fn merged_worktrees(s: Shared<'_>, repo: String) -> R<crate::cleanup::Cleanup> {
        super::merged_worktrees(s.inner().clone(), repo).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> RepoRef {
        RepoRef {
            owner: "acme".into(),
            repo: "web".into(),
        }
    }

    const HEAD: &str = "1111111111111111111111111111111111111111";

    #[test]
    fn builds_the_create_payload() {
        let p = create_payload(
            "feature/checkout",
            " main ",
            " Checkout form ",
            "- one\n- two\n\n",
            false,
        )
        .unwrap();
        assert_eq!(
            p,
            CreatePull {
                head: "feature/checkout".into(),
                base: "main".into(),
                title: "Checkout form".into(),
                body: "- one\n- two".into(),
            }
        );
        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"head": "feature/checkout", "base": "main", "title": "Checkout form", "body": "- one\n- two"})
        );
        // Drafts through Gitea's WIP prefix, not twice.
        assert_eq!(create_payload("f", "main", "X", "", true).unwrap().title, "WIP: X");
        assert_eq!(
            create_payload("f", "main", "[WIP] X", "", true).unwrap().title,
            "[WIP] X"
        );
        assert_eq!(create_payload("f", "main", "wip: X", "", true).unwrap().title, "wip: X");
        assert!(create_payload("f", "main", "  ", "", false).is_err());
        assert!(create_payload("f", "", "X", "", false).is_err());
        assert!(create_payload("main", "main", "X", "", false).is_err());
    }

    #[test]
    fn reads_the_created_pull_and_the_default_branch() {
        let c: ApiCreated = serde_json::from_str(include_str!("fixtures/gitea_pull_created.json")).unwrap();
        assert_eq!(c.number, 15);
        assert_eq!(c.html_url, "https://git.example.com/acme/web/pulls/15");
        let r: ApiRepoInfo = serde_json::from_str(include_str!("fixtures/gitea_repo.json")).unwrap();
        assert_eq!(r.default_branch, "develop");
        assert_eq!(
            gitea::api_message(
                br#"{"message":"pull request already exists for these targets [id: 12]\nmore","url":"x"}"#
            )
            .as_deref(),
            Some("pull request already exists for these targets [id: 12]")
        );
        assert_eq!(gitea::api_message(b"not json"), None);
    }

    fn batches() -> Vec<(ApiReviewFull, Vec<ApiReviewComment>)> {
        let reviews: Vec<ApiReviewFull> = serde_json::from_str(include_str!("fixtures/gitea_reviews.json")).unwrap();
        let comments = |id: u64| -> Vec<ApiReviewComment> {
            match id {
                1 => serde_json::from_str(include_str!("fixtures/gitea_review_comments_1.json")).unwrap(),
                4 => serde_json::from_str(include_str!("fixtures/gitea_review_comments_4.json")).unwrap(),
                _ => vec![],
            }
        };
        reviews
            .into_iter()
            .filter(|r| r.comments_count > 0)
            .map(|r| {
                let c = comments(r.id);
                (r, c)
            })
            .collect()
    }

    #[test]
    fn maps_review_comments_by_file_and_line() {
        let head_file = "line 1\nline 2\nimport { zip } from \"./zip\";\n";
        let out = map_comments(batches(), HEAD, |path, line| {
            (path == "src/checkout/address.ts")
                .then(|| head_file.lines().nth(line as usize - 1).map(str::to_string))
                .flatten()
        });
        let brief: Vec<(&str, u32, bool, bool, bool, &str)> = out
            .iter()
            .map(|c| {
                (
                    c.path.as_str(),
                    c.line,
                    c.old_side,
                    c.outdated,
                    c.resolved,
                    c.author.as_str(),
                )
            })
            .collect();
        assert_eq!(
            brief,
            vec![
                // Old-side comment on the current head: not outdated.
                ("README.md", 5, true, false, true, "dave"),
                // Made on an older commit, but the line still reads the same at line 3.
                ("src/checkout/address.ts", 3, false, false, false, "bob"),
                // Older commit and the line changed.
                ("src/checkout/address.ts", 8, false, true, false, "bob"),
                ("src/checkout/form.tsx", 7, false, false, false, "dave"),
                ("src/checkout/form.tsx", 7, false, false, false, "dave"),
            ]
        );
        assert_eq!(out[3].body, "Use the shared validator here.");
        assert_eq!(
            out[3].url,
            "https://git.example.com/acme/web/pulls/12/files#issuecomment-41"
        );
        // Same line: in order of creation.
        assert!(out[3].created < out[4].created);
    }

    #[test]
    fn takes_the_commented_line_from_the_hunk() {
        assert_eq!(hunk_line("@@ -1,2 +1,3 @@\n a\n+b"), Some("b"));
        assert_eq!(hunk_line("@@ -1,2 +1,3 @@\n a\n c\n"), Some("c"));
        assert_eq!(hunk_line("@@ -1 +1 @@"), None);
        assert_eq!(hunk_line(""), None);
    }

    #[test]
    fn finds_merged_pulls_for_squash_merged_branches() {
        let pulls: Vec<ApiPull> = serde_json::from_str(include_str!("fixtures/gitea_pulls.json")).unwrap();
        let branches = ["fix/session-expiry", "feature/checkout", "fork-only", "nothing"].map(String::from);
        let m = merged_pulls(&pulls, &repo(), &branches);
        assert_eq!(m.len(), 1);
        assert_eq!(
            m.get("fix/session-expiry"),
            Some(&(
                9,
                "https://git.example.com/acme/web/pulls/9".to_string(),
                "dddd".to_string()
            ))
        );
    }
}
