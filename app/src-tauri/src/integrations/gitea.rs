//! Gitea API v1, reading: the pull request of a branch, its reviews and the combined commit
//! status (writing pull requests: `pulls.rs`). Requests go only to configured hosts (see `mod.rs`).

use super::remote::RepoRef;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};

/// Largest response body accepted (a page of 50 pull requests is far below).
const MAX_BODY: usize = 4 << 20;

// ---------- API shapes (only the fields used) ----------

#[derive(Deserialize, Debug)]
pub struct ApiUser {
    pub login: String,
}

#[derive(Deserialize, Debug, Clone)]
struct ApiRepo {
    #[serde(default)]
    full_name: String,
}

#[derive(Deserialize, Debug, Clone)]
pub(super) struct ApiBranch {
    #[serde(rename = "ref", default)]
    pub(super) ref_name: String,
    #[serde(default)]
    pub(super) sha: String,
    #[serde(default)]
    repo: Option<ApiRepo>,
}

#[derive(Deserialize, Debug, Clone)]
pub(super) struct ApiPull {
    pub(super) number: u64,
    #[serde(default)]
    pub(super) title: String,
    pub(super) state: String,
    #[serde(default)]
    pub(super) merged: bool,
    #[serde(default)]
    pub(super) draft: bool,
    #[serde(default)]
    pub(super) html_url: String,
    pub(super) head: ApiBranch,
}

#[derive(Deserialize, Debug)]
struct ApiReview {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    user: Option<ApiUser>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    dismissed: bool,
    #[serde(default)]
    comments_count: u32,
}

#[derive(Deserialize, Debug)]
struct ApiStatus {
    /// Gitea names the state `status`; `state` is accepted for older and compatible servers.
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
    #[serde(default)]
    context: String,
}

#[derive(Deserialize, Debug)]
struct ApiCombined {
    #[serde(default)]
    state: String,
    #[serde(default)]
    statuses: Option<Vec<ApiStatus>>,
}

// ---------- what the UI gets ----------

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ReviewState {
    Approved,
    ChangesRequested,
    Pending,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CiState {
    Success,
    Pending,
    Failure,
    Error,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullInfo {
    pub number: u64,
    pub title: String,
    pub state: PrState,
    pub draft: bool,
    pub url: String,
    pub review: ReviewState,
    /// Submitted reviews (approvals, change requests, comments).
    pub reviews: u32,
    /// Comments made in reviews (on lines of the diff).
    pub review_comments: u32,
    /// Head commit of the pull request.
    #[serde(skip)]
    pub head_sha: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CiCheck {
    pub name: String,
    pub state: CiState,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CiInfo {
    pub state: CiState,
    /// Page of the first failing (else pending, else any) check.
    pub url: Option<String>,
    pub checks: Vec<CiCheck>,
    pub sha: String,
}

// ---------- mapping ----------

/// The pull request of `branch` from a page of pulls (newest update first): an open one if
/// there is one, else the most recently updated. Only pulls from the same repository count.
pub(super) fn pick_pull(pulls: Vec<ApiPull>, repo: &RepoRef, branch: &str) -> Option<ApiPull> {
    let full = format!("{}/{}", repo.owner, repo.repo).to_ascii_lowercase();
    let mut matching: Vec<ApiPull> = pulls
        .into_iter()
        .filter(|p| p.head.ref_name == branch)
        .filter(|p| {
            p.head
                .repo
                .as_ref()
                .is_none_or(|r| r.full_name.is_empty() || r.full_name.to_ascii_lowercase() == full)
        })
        .collect();
    let open = matching.iter().position(|p| p.state == "open");
    match open {
        Some(i) => Some(matching.swap_remove(i)),
        None if !matching.is_empty() => Some(matching.remove(0)),
        None => None,
    }
}

/// Approved / changes requested from each reviewer's latest deciding review (not dismissed);
/// a change request of anyone outweighs approvals. No deciding review: pending.
fn review_state(reviews: &[ApiReview]) -> ReviewState {
    let mut latest: std::collections::HashMap<&str, (u64, &str)> = std::collections::HashMap::new();
    for r in reviews {
        if r.dismissed || !matches!(r.state.as_str(), "APPROVED" | "REQUEST_CHANGES") {
            continue;
        }
        let who = r.user.as_ref().map(|u| u.login.as_str()).unwrap_or("");
        let e = latest.entry(who).or_insert((r.id, r.state.as_str()));
        if r.id >= e.0 {
            *e = (r.id, r.state.as_str());
        }
    }
    if latest.values().any(|(_, s)| *s == "REQUEST_CHANGES") {
        ReviewState::ChangesRequested
    } else if latest.values().any(|(_, s)| *s == "APPROVED") {
        ReviewState::Approved
    } else {
        ReviewState::Pending
    }
}

fn pull_info(p: ApiPull, reviews: &[ApiReview]) -> PullInfo {
    let submitted: Vec<&ApiReview> = reviews
        .iter()
        .filter(|r| !matches!(r.state.as_str(), "PENDING" | "REQUEST_REVIEW" | ""))
        .collect();
    PullInfo {
        number: p.number,
        title: p.title,
        state: if p.merged {
            PrState::Merged
        } else if p.state == "open" {
            PrState::Open
        } else {
            PrState::Closed
        },
        draft: p.draft,
        url: p.html_url,
        review: review_state(reviews),
        reviews: submitted.len() as u32,
        review_comments: submitted.iter().map(|r| r.comments_count).sum(),
        head_sha: p.head.sha,
    }
}

fn ci_state(s: &str) -> Option<CiState> {
    Some(match s {
        "success" | "warning" | "skipped" => CiState::Success,
        "pending" | "running" | "queued" | "blocked" => CiState::Pending,
        "failure" => CiState::Failure,
        "error" => CiState::Error,
        _ => return None,
    })
}

/// A status link: absolute, or relative to the host (Gitea Actions); other hosts' links are kept
/// as they are, they only open in a browser tab.
fn resolve(base: &str, url: &str) -> Option<String> {
    if url.is_empty() {
        return None;
    }
    if Url::parse(url).is_ok() {
        return Some(url.to_string());
    }
    let b = Url::parse(&format!("{}/", base.trim_end_matches('/'))).ok()?;
    let rel = url.trim_start_matches('/');
    // Relative links of Gitea already contain the sub path of the instance.
    let prefix = b.path().trim_matches('/');
    let rel = if !prefix.is_empty() {
        rel.strip_prefix(prefix)
            .map(|r| r.trim_start_matches('/'))
            .unwrap_or(rel)
    } else {
        rel
    };
    b.join(rel).ok().map(String::from)
}

fn ci_info(base: &str, c: ApiCombined, sha: &str) -> Option<CiInfo> {
    let statuses = c.statuses.unwrap_or_default();
    let state = ci_state(&c.state)?;
    if statuses.is_empty() {
        return None;
    }
    let checks: Vec<(CiCheck, Option<String>)> = statuses
        .into_iter()
        .map(|s| {
            let st = s.status.or(s.state).unwrap_or_default();
            (
                CiCheck {
                    name: s.context,
                    state: ci_state(&st).unwrap_or(CiState::Pending),
                },
                s.target_url,
            )
        })
        .collect();
    let link = [CiState::Failure, CiState::Error, CiState::Pending, CiState::Success]
        .iter()
        .find_map(|want| {
            checks
                .iter()
                .find(|(c, u)| c.state == *want && u.as_deref().is_some_and(|u| !u.is_empty()))
        })
        .and_then(|(_, u)| resolve(base, u.as_deref().unwrap_or("")));
    Some(CiInfo {
        state,
        url: link,
        checks: checks.into_iter().map(|(c, _)| c).collect(),
        sha: sha.to_string(),
    })
}

// ---------- HTTP ----------

pub(super) fn api_url(base: &str, path: &str) -> Result<Url, String> {
    Url::parse(&format!("{base}/api/v1{path}")).map_err(|e| e.to_string())
}

/// Path segment encoding (owner, repository and refs may contain `/`, `#`, …).
pub(super) fn seg(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub(super) async fn get<T: for<'de> Deserialize<'de>>(
    client: &Client,
    url: Url,
    token: Option<&str>,
) -> Result<T, String> {
    send(client.get(url.clone()), &url, token).await
}

/// `POST` with a JSON body. Gitea explains refused writes (409, 422) in a `message` field, which
/// is passed on.
pub(super) async fn post<B: Serialize, T: for<'de> Deserialize<'de>>(
    client: &Client,
    url: Url,
    token: Option<&str>,
    body: &B,
) -> Result<T, String> {
    send(client.post(url.clone()).json(body), &url, token).await
}

/// Text of a Gitea error answer (`{"message": "…"}`), shortened to one line.
pub(super) fn api_message(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Msg {
        #[serde(default)]
        message: String,
    }
    let m: Msg = serde_json::from_slice(body).ok()?;
    let line = m.message.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(300).collect())
}

async fn send<T: for<'de> Deserialize<'de>>(
    req: reqwest::RequestBuilder,
    url: &Url,
    token: Option<&str>,
) -> Result<T, String> {
    let host = url.host_str().unwrap_or("").to_string();
    let mut req = req.header("Accept", "application/json");
    if let Some(t) = token {
        req = req.header("Authorization", format!("token {t}"));
    }
    let res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("{host}: timed out")
        } else if e.is_redirect() {
            format!("{host}: redirected to another host")
        } else {
            format!("{host}: connection failed")
        }
    })?;
    let status = res.status();
    if status.is_redirection() {
        return Err(format!("{host}: redirected to another host"));
    }
    if !status.is_success() {
        let detail = match status {
            StatusCode::CONFLICT
            | StatusCode::UNPROCESSABLE_ENTITY
            | StatusCode::BAD_REQUEST
            | StatusCode::FORBIDDEN => res
                .bytes()
                .await
                .ok()
                .filter(|b| b.len() <= MAX_BODY)
                .and_then(|b| api_message(&b)),
            _ => None,
        };
        return Err(match (status, detail) {
            (StatusCode::UNAUTHORIZED, _) => format!("{host}: token missing or rejected (401)"),
            // E.g. a token without write permission: "token does not have at least one of required scope(s)".
            (StatusCode::FORBIDDEN, Some(m)) => format!("{host}: access denied (403): {m}"),
            (StatusCode::FORBIDDEN, None) => format!("{host}: access denied (403)"),
            (StatusCode::NOT_FOUND, _) => format!("{host}: not found (404)"),
            (s, Some(m)) => format!("{host}: {m} ({})", s.as_u16()),
            (s, None) => format!("{host}: HTTP {}", s.as_u16()),
        });
    }
    if res.content_length().is_some_and(|n| n as usize > MAX_BODY) {
        return Err(format!("{host}: response too large"));
    }
    let body = res.bytes().await.map_err(|_| format!("{host}: connection failed"))?;
    if body.len() > MAX_BODY {
        return Err(format!("{host}: response too large"));
    }
    serde_json::from_slice(&body).map_err(|_| format!("{host}: unexpected answer (is this a Gitea server?)"))
}

/// `GET /user`: the login the token belongs to.
pub async fn current_user(client: &Client, base: &str, token: Option<&str>) -> Result<String, String> {
    let u: ApiUser = get(client, api_url(base, "/user")?, token).await?;
    Ok(u.login)
}

/// Pull request and CI state of `branch`. `fallback_sha` (the branch's upstream commit) is used
/// for the commit status when there is no open pull request.
pub async fn branch_info(
    client: &Client,
    base: &str,
    token: Option<&str>,
    repo: &RepoRef,
    branch: &str,
    fallback_sha: Option<&str>,
) -> Result<(Option<PullInfo>, Option<CiInfo>), String> {
    let r = format!("/repos/{}/{}", seg(&repo.owner), seg(&repo.repo));
    let mut url = api_url(base, &format!("{r}/pulls"))?;
    url.query_pairs_mut()
        .append_pair("state", "all")
        .append_pair("sort", "recentupdate")
        .append_pair("limit", "50");
    let pulls: Vec<ApiPull> = get(client, url, token).await?;
    let pr = match pick_pull(pulls, repo, branch) {
        Some(p) => {
            let reviews: Vec<ApiReview> = get(
                client,
                api_url(base, &format!("{r}/pulls/{}/reviews", p.number))?,
                token,
            )
            .await?;
            Some(pull_info(p, &reviews))
        }
        None => None,
    };
    let sha = match &pr {
        Some(p) if p.state == PrState::Open && !p.head_sha.is_empty() => Some(p.head_sha.clone()),
        _ => fallback_sha.map(str::to_string),
    };
    let ci = match sha {
        Some(sha) => {
            let c: ApiCombined = get(
                client,
                api_url(base, &format!("{r}/commits/{}/status", seg(&sha)))?,
                token,
            )
            .await?;
            ci_info(base, c, &sha)
        }
        None => None,
    };
    Ok((pr, ci))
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

    fn pulls() -> Vec<ApiPull> {
        serde_json::from_str(include_str!("fixtures/gitea_pulls.json")).unwrap()
    }

    fn reviews() -> Vec<ApiReview> {
        serde_json::from_str(include_str!("fixtures/gitea_reviews.json")).unwrap()
    }

    #[test]
    fn picks_the_open_pull_of_the_branch() {
        let p = pick_pull(pulls(), &repo(), "feature/checkout").unwrap();
        assert_eq!(p.number, 12);
        // Only a merged one left: the most recently updated.
        let p = pick_pull(pulls(), &repo(), "fix/session-expiry").unwrap();
        assert_eq!(p.number, 9);
        // Pulls from forks with the same branch name do not count.
        assert!(pick_pull(pulls(), &repo(), "fork-only").is_none());
        assert!(pick_pull(pulls(), &repo(), "main").is_none());
    }

    #[test]
    fn maps_a_pull_with_its_reviews() {
        let p = pick_pull(pulls(), &repo(), "feature/checkout").unwrap();
        let info = pull_info(p, &reviews());
        assert_eq!(info.number, 12);
        assert_eq!(info.title, "Checkout: validate the address form");
        assert_eq!(info.state, PrState::Open);
        assert!(!info.draft);
        assert_eq!(info.url, "https://git.example.com/acme/web/pulls/12");
        // bob approved after requesting changes, carol's change request was dismissed,
        // dave's latest is a change request.
        assert_eq!(info.review, ReviewState::ChangesRequested);
        // Pending and requested reviews do not count.
        assert_eq!(info.reviews, 5);
        assert_eq!(info.review_comments, 2 + 1 + 3);
        assert_eq!(info.head_sha, "1111111111111111111111111111111111111111");

        let merged = pick_pull(pulls(), &repo(), "fix/session-expiry").unwrap();
        assert_eq!(pull_info(merged, &[]).state, PrState::Merged);
    }

    #[test]
    fn review_state_from_each_reviewers_latest_decision() {
        let r = |id: u64, who: &str, state: &str, dismissed: bool| ApiReview {
            id,
            user: Some(ApiUser { login: who.into() }),
            state: state.into(),
            dismissed,
            comments_count: 0,
        };
        assert_eq!(review_state(&[]), ReviewState::Pending);
        assert_eq!(review_state(&[r(1, "a", "COMMENT", false)]), ReviewState::Pending);
        assert_eq!(review_state(&[r(1, "a", "APPROVED", false)]), ReviewState::Approved);
        assert_eq!(
            review_state(&[r(1, "a", "REQUEST_CHANGES", false), r(2, "a", "APPROVED", false)]),
            ReviewState::Approved
        );
        assert_eq!(
            review_state(&[r(1, "a", "APPROVED", false), r(2, "b", "REQUEST_CHANGES", false)]),
            ReviewState::ChangesRequested
        );
        assert_eq!(
            review_state(&[r(1, "a", "APPROVED", false), r(2, "b", "REQUEST_CHANGES", true)]),
            ReviewState::Approved
        );
    }

    #[test]
    fn maps_the_combined_status() {
        let c: ApiCombined = serde_json::from_str(include_str!("fixtures/gitea_status.json")).unwrap();
        let ci = ci_info("https://git.example.com", c, "abc").unwrap();
        assert_eq!(ci.state, CiState::Failure);
        assert_eq!(ci.sha, "abc");
        assert_eq!(
            ci.checks,
            vec![
                CiCheck {
                    name: "ci/build".into(),
                    state: CiState::Success
                },
                CiCheck {
                    name: "ci/test".into(),
                    state: CiState::Failure
                },
                CiCheck {
                    name: "lint".into(),
                    state: CiState::Pending
                },
            ]
        );
        // The failing check's page, made absolute.
        assert_eq!(
            ci.url.as_deref(),
            Some("https://git.example.com/acme/web/actions/runs/7/jobs/1")
        );

        let empty: ApiCombined = serde_json::from_str(r#"{"state":"","statuses":null,"total_count":0}"#).unwrap();
        assert!(ci_info("https://git.example.com", empty, "abc").is_none());
    }

    #[test]
    fn resolves_status_links() {
        let b = "https://example.com/gitea";
        assert_eq!(
            resolve(b, "https://ci.example.com/x").as_deref(),
            Some("https://ci.example.com/x")
        );
        assert_eq!(
            resolve(b, "/gitea/acme/web/actions/runs/1").as_deref(),
            Some("https://example.com/gitea/acme/web/actions/runs/1")
        );
        assert_eq!(
            resolve(b, "acme/web/actions/runs/1").as_deref(),
            Some("https://example.com/gitea/acme/web/actions/runs/1")
        );
        assert_eq!(resolve(b, ""), None);
    }

    #[test]
    fn encodes_path_segments() {
        assert_eq!(seg("feature/x y#1"), "feature%2Fx%20y%231");
        assert_eq!(seg("acme-web_2.0"), "acme-web_2.0");
    }
}
