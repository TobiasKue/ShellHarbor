//! Jira Cloud (`https://<site>.atlassian.net`, REST API v3, Basic auth with the account's e-mail
//! and an API token). Reads the issue of a worktree's branch and searches issues; writes
//! (transitions, comments) only on an explicit user action or a later automation's call.
//! Requests go only to configured sites (see `mod.rs`); the token lives in the OS credential
//! store under `jira:<site host>`, the site URL, e-mail and account id in `integrations.json`.

use super::jira_adf;
use super::{blocking, save_config, Integrations, JiraSite, Shared, CACHE_TTL, R};
use reqwest::{Client, Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

/// Largest response body accepted (a page of 100 changelog entries is far below).
const MAX_BODY: usize = 8 << 20;
/// Project keys of a site change rarely; they decide which branch names name an issue.
const PROJECTS_TTL: Duration = Duration::from_secs(10 * 60);
/// Pages read at most from paginated lists (projects, comments, changelog).
const MAX_PAGES: usize = 20;
/// Fields read for chips and search results.
const ISSUE_FIELDS: &str = "summary,status,issuetype,priority,assignee";
/// Folder in a worktree for files ShellHarbor writes there (see `repo_settings.rs`).
pub const TICKET_DIR: &str = crate::repo_settings::DIR;

// ---------- sites, credentials ----------

/// Normalised site URL `https://<name>.atlassian.net` from a URL, a host or just the name.
pub fn normalize_site(input: &str) -> R<String> {
    let s = input.trim().trim_end_matches('/');
    if s.is_empty() {
        return Err("Enter the Jira Cloud site, e.g. https://example.atlassian.net".into());
    }
    let with_scheme = if s.contains("://") {
        s.to_string()
    } else if s.contains('.') {
        format!("https://{s}")
    } else {
        format!("https://{s}.atlassian.net")
    };
    let u = Url::parse(&with_scheme).map_err(|_| format!("Not a valid URL: {s}"))?;
    if u.scheme() != "https" {
        return Err("Jira Cloud sites use https://".into());
    }
    if !u.username().is_empty() || u.password().is_some() || u.port().is_some() {
        return Err(format!("Not a Jira Cloud site: {s}"));
    }
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    let name = host.strip_suffix(".atlassian.net").unwrap_or("");
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("Not a Jira Cloud site (https://<name>.atlassian.net): {s}"));
    }
    Ok(format!("https://{host}"))
}

/// Credential store account of a site: `jira:<host>`.
pub fn jira_account(site: &str) -> String {
    format!("jira:{}", site.split_once("://").map(|(_, h)| h).unwrap_or(site))
}

/// A configured site as the UI sees it: never the token itself.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JiraSiteView {
    pub site: String,
    pub email: String,
    pub token_set: bool,
    /// Of the token's user, learnt by the last successful test.
    pub account_id: Option<String>,
}

/// Site, e-mail and token for a request. No `Debug`: it holds the token.
pub struct Auth {
    pub site: String,
    email: String,
    token: String,
}

impl Integrations {
    pub(crate) fn jira_sites(&self) -> Vec<JiraSite> {
        self.config.lock().unwrap().jira.clone()
    }

    fn jira_token(&self, site: &str) -> R<Option<String>> {
        let account = jira_account(site);
        if let Some(t) = self.tokens.lock().unwrap().get(&account) {
            return Ok(t.clone());
        }
        let t = self.secrets.get(&account)?;
        self.tokens.lock().unwrap().insert(account, t.clone());
        Ok(t)
    }

    pub fn jira_view(&self) -> Vec<JiraSiteView> {
        self.jira_sites()
            .into_iter()
            .map(|j| {
                let token_set = self.jira_token(&j.site).ok().flatten().is_some();
                JiraSiteView {
                    site: j.site,
                    email: j.email,
                    token_set,
                    account_id: j.account_id,
                }
            })
            .collect()
    }

    /// Adds a site or updates its e-mail, and stores a new token if one is given.
    pub fn save_jira(&self, site: &str, email: &str, token: Option<&str>) -> R<JiraSiteView> {
        let site = normalize_site(site)?;
        let email = email.trim();
        if !email.is_empty() && (!email.contains('@') || email.chars().any(char::is_whitespace)) {
            return Err("Enter the e-mail address of your Atlassian account".into());
        }
        let exists = self.config.lock().unwrap().jira.iter().any(|j| j.site == site);
        if !exists && email.is_empty() {
            return Err("Enter the e-mail address of your Atlassian account".into());
        }
        if let Some(t) = token.map(str::trim).filter(|t| !t.is_empty()) {
            if t.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err("The token contains spaces or line breaks".into());
            }
            let account = jira_account(&site);
            self.secrets.set(&account, t)?;
            self.tokens.lock().unwrap().insert(account, Some(t.to_string()));
        }
        {
            let mut c = self.config.lock().unwrap();
            match c.jira.iter_mut().find(|j| j.site == site) {
                Some(j) => {
                    if !email.is_empty() && j.email != email {
                        j.email = email.to_string();
                        j.account_id = None;
                    }
                }
                None => {
                    c.jira.push(JiraSite {
                        site: site.clone(),
                        email: email.to_string(),
                        account_id: None,
                    });
                }
            }
            save_config(&self.file, &c)?;
        }
        Ok(self
            .jira_view()
            .into_iter()
            .find(|v| v.site == site)
            .expect("site just saved"))
    }

    /// Removes a site and its token.
    pub fn remove_jira(&self, site: &str) -> R<()> {
        let account = jira_account(site);
        self.secrets.delete(&account)?;
        self.tokens.lock().unwrap().remove(&account);
        let mut c = self.config.lock().unwrap();
        c.jira.retain(|j| j.site != site);
        save_config(&self.file, &c)
    }

    fn set_jira_account_id(&self, site: &str, id: &str) -> R<()> {
        let mut c = self.config.lock().unwrap();
        if let Some(j) = c.jira.iter_mut().find(|j| j.site == site) {
            if j.account_id.as_deref() != Some(id) {
                j.account_id = Some(id.to_string());
                save_config(&self.file, &c)?;
            }
        }
        Ok(())
    }

    /// Credentials of a configured site; `None` without a stored token.
    pub(crate) fn jira_auth(&self, site: &str) -> R<Option<Auth>> {
        let Some(j) = self.jira_sites().into_iter().find(|j| j.site == site) else {
            return Err("Jira site is not configured".into());
        };
        Ok(self.jira_token(&j.site)?.map(|token| Auth {
            site: j.site,
            email: j.email,
            token,
        }))
    }

    pub(crate) fn jira_auth_required(&self, site: &str) -> R<Auth> {
        self.jira_auth(site)?
            .ok_or_else(|| "No API token stored for this Jira site".to_string())
    }
}

// ---------- issue keys in branch names ----------

/// Whether `s` looks like an issue key: `ABC-123` (project key: a letter, then letters, digits
/// or `_`, upper case).
pub fn is_issue_key(s: &str) -> bool {
    let Some((project, number)) = s.rsplit_once('-') else {
        return false;
    };
    let mut p = project.chars();
    p.next().is_some_and(|c| c.is_ascii_uppercase())
        && p.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !number.is_empty()
        && number.chars().all(|c| c.is_ascii_digit())
}

/// Every `KEY-123` in a branch name, upper-cased, in order: `feature/ABC-123-foo` and
/// `claude/abc-123` give `ABC-123`. A key starts at the beginning or after a character that is
/// not a letter or digit; its number ends before the next non-digit.
pub fn key_candidates(branch: &str) -> Vec<String> {
    let b = branch.as_bytes();
    let mut out = Vec::new();
    for start in 0..b.len() {
        if !b[start].is_ascii_alphabetic() || (start > 0 && b[start - 1].is_ascii_alphanumeric()) {
            continue;
        }
        let mut i = start + 1;
        while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
            i += 1;
        }
        if i >= b.len() || b[i] != b'-' {
            continue;
        }
        let digits = i + 1;
        let mut j = digits;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j == digits || (j < b.len() && b[j].is_ascii_alphabetic()) {
            continue;
        }
        let key = branch[start..j].to_ascii_uppercase();
        if is_issue_key(&key) && !out.contains(&key) {
            out.push(key);
        }
    }
    out
}

/// The first key in `branch` whose project exists (`projects`: the site's project keys).
pub fn issue_key(branch: &str, projects: &HashSet<String>) -> Option<String> {
    key_candidates(branch)
        .into_iter()
        .find(|k| k.rsplit_once('-').is_some_and(|(p, _)| projects.contains(p)))
}

// ---------- API shapes (only the fields used) ----------

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct ApiUser {
    #[serde(default)]
    account_id: String,
    #[serde(default)]
    display_name: String,
}

#[derive(Deserialize, Debug)]
struct ApiNamed {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize, Debug)]
struct ApiCategory {
    #[serde(default)]
    key: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ApiStatus {
    #[serde(default)]
    name: String,
    #[serde(default)]
    status_category: Option<ApiCategory>,
}

#[derive(Deserialize, Debug, Default)]
struct ApiFields {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    status: Option<ApiStatus>,
    #[serde(default)]
    issuetype: Option<ApiNamed>,
    #[serde(default)]
    priority: Option<ApiNamed>,
    #[serde(default)]
    assignee: Option<ApiUser>,
    #[serde(default)]
    description: Option<Value>,
}

#[derive(Deserialize, Debug)]
struct ApiIssue {
    key: String,
    #[serde(default)]
    fields: ApiFields,
}

#[derive(Deserialize, Debug)]
struct ApiProject {
    key: String,
}

/// A page of `/project/search`, `/issue/{key}/changelog` and similar lists.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ApiPage<T> {
    #[serde(default = "Vec::new")]
    values: Vec<T>,
    #[serde(default)]
    is_last: Option<bool>,
    #[serde(default)]
    total: Option<usize>,
}

#[derive(Deserialize, Debug)]
struct ApiSearch {
    #[serde(default)]
    issues: Vec<ApiIssue>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ApiTransition {
    id: String,
    #[serde(default)]
    name: String,
    to: ApiStatus,
    #[serde(default)]
    is_available: Option<bool>,
}

#[derive(Deserialize, Debug)]
struct ApiTransitions {
    #[serde(default)]
    transitions: Vec<ApiTransition>,
}

#[derive(Deserialize, Debug)]
struct ApiComment {
    id: String,
    #[serde(default)]
    author: Option<ApiUser>,
    #[serde(default)]
    created: String,
    #[serde(default)]
    body: Value,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ApiComments {
    #[serde(default)]
    comments: Vec<ApiComment>,
    #[serde(default)]
    total: usize,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ApiChangeItem {
    #[serde(default)]
    field: String,
    #[serde(default)]
    field_id: Option<String>,
    #[serde(default)]
    from_string: Option<String>,
    #[serde(default)]
    to_string: Option<String>,
}

#[derive(Deserialize, Debug)]
struct ApiHistory {
    #[serde(default)]
    author: Option<ApiUser>,
    #[serde(default)]
    created: String,
    #[serde(default)]
    items: Vec<ApiChangeItem>,
}

// ---------- what callers get ----------

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JiraUser {
    pub account_id: String,
    pub display_name: String,
}

/// An issue as chips and search results show it.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub site: String,
    pub key: String,
    /// `https://<site>/browse/<key>`.
    pub url: String,
    pub summary: String,
    pub status: String,
    /// Status category: `new`, `indeterminate`, `done` or `undefined`.
    pub category: String,
    pub issue_type: String,
    pub priority: Option<String>,
    pub assignee: Option<JiraUser>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub id: String,
    pub name: String,
    /// Target status.
    pub to: String,
    pub category: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author: Option<JiraUser>,
    pub created: String,
    pub markdown: String,
}

/// The ticket file written into a new worktree.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TicketFile {
    /// Relative to the worktree: `.shellharbor/ticket-<KEY>.md`.
    pub path: String,
    pub key: String,
    pub summary: String,
    pub url: String,
}

// ---------- mapping ----------

fn category(c: Option<&ApiCategory>) -> String {
    match c.map(|c| c.key.as_str()) {
        Some(k @ ("new" | "indeterminate" | "done")) => k.to_string(),
        _ => "undefined".into(),
    }
}

fn user(u: Option<ApiUser>) -> Option<JiraUser> {
    u.filter(|u| !u.account_id.is_empty() || !u.display_name.is_empty())
        .map(|u| JiraUser {
            account_id: u.account_id,
            display_name: u.display_name,
        })
}

fn issue_of(site: &str, i: ApiIssue) -> Issue {
    let f = i.fields;
    let (status, cat) = match &f.status {
        Some(s) => (s.name.clone(), category(s.status_category.as_ref())),
        None => (String::new(), "undefined".into()),
    };
    Issue {
        site: site.to_string(),
        url: format!("{site}/browse/{}", i.key),
        key: i.key,
        summary: f.summary,
        status,
        category: cat,
        issue_type: f.issuetype.map(|t| t.name).unwrap_or_default(),
        priority: f.priority.map(|p| p.name).filter(|p| !p.is_empty()),
        assignee: user(f.assignee),
    }
}

fn transitions_of(t: ApiTransitions) -> Vec<Transition> {
    t.transitions
        .into_iter()
        .filter(|t| t.is_available != Some(false))
        .map(|t| Transition {
            id: t.id,
            name: t.name,
            category: category(t.to.status_category.as_ref()),
            to: t.to.name,
        })
        .collect()
}

/// The transition that leads to the status named `target` (case-insensitive); failing that,
/// the transition named so.
pub fn pick_transition<'a>(list: &'a [Transition], target: &str) -> Option<&'a Transition> {
    let t = target.trim();
    list.iter()
        .find(|x| x.to.eq_ignore_ascii_case(t))
        .or_else(|| list.iter().find(|x| x.name.eq_ignore_ascii_case(t)))
}

fn comment_of(c: ApiComment) -> Comment {
    Comment {
        id: c.id,
        author: user(c.author),
        created: c.created,
        markdown: jira_adf::to_markdown(&c.body),
    }
}

/// Who added `label` most recently, from the issue's changelog (oldest entry first).
fn label_added_by(histories: &[ApiHistory], label: &str) -> Option<JiraUser> {
    let has = |s: &Option<String>| s.as_deref().unwrap_or("").split_whitespace().any(|l| l == label);
    histories
        .iter()
        .filter(|h| {
            h.items.iter().any(|i| {
                (i.field_id.as_deref() == Some("labels") || i.field.eq_ignore_ascii_case("labels"))
                    && has(&i.to_string)
                    && !has(&i.from_string)
            })
        })
        .max_by(|a, b| a.created.cmp(&b.created))
        .and_then(|h| user(h.author.clone()))
}

/// Own open issues first, the rest in the order the server gave.
pub fn own_open_first(mut issues: Vec<Issue>, account_id: Option<&str>) -> Vec<Issue> {
    if let Some(me) = account_id {
        issues.sort_by_key(|i| !(i.category != "done" && i.assignee.as_ref().is_some_and(|a| a.account_id == me)));
    }
    issues
}

/// The search text as words JQL's `text ~` accepts (operators and quotes become spaces).
fn search_words(query: &str) -> String {
    query
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '.' {
                c
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// JQL of the "new worktree from ticket" search: without text the user's own open issues,
/// otherwise all open issues matching the text, recently updated first.
pub fn search_jql(query: &str) -> String {
    let words = search_words(query);
    if words.is_empty() {
        "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC".into()
    } else {
        format!("text ~ \"{words}\" AND statusCategory != Done ORDER BY updated DESC")
    }
}

/// The ticket file's Markdown: heading, link, facts and the description.
pub fn ticket_markdown(issue: &Issue, description: &str) -> String {
    let mut facts = vec![format!("Status: {}", issue.status)];
    if !issue.issue_type.is_empty() {
        facts.push(format!("Type: {}", issue.issue_type));
    }
    if let Some(p) = &issue.priority {
        facts.push(format!("Priority: {p}"));
    }
    // No assignee: the file is meant to be committed, and names of people do not belong there.
    let description = if description.trim().is_empty() {
        "_No description._"
    } else {
        description.trim()
    };
    format!(
        "# {}: {}\n\n{}\n\n{}\n\n## Description\n\n{}\n\n<!-- Written by ShellHarbor from Jira. -->\n",
        issue.key,
        issue.summary,
        issue.url,
        facts.join(" · "),
        description
    )
}

/// Writes `.shellharbor/ticket-<key>.md` into a worktree. Whether it is committed is up to the
/// user: no `.gitignore` or `info/exclude` entry is written.
pub(crate) fn write_ticket_file(worktree: &Path, key: &str, content: &str) -> R<String> {
    if !is_issue_key(key) {
        return Err(format!("Not an issue key: {key}"));
    }
    if !worktree.is_absolute() || !worktree.is_dir() {
        return Err("The worktree folder does not exist".into());
    }
    let rel = format!("{TICKET_DIR}/ticket-{key}.md");
    // The repository could bring `.shellharbor` or the file as a link to somewhere outside.
    crate::repo_settings::reject_links(worktree, Path::new(&rel))?;
    let dir = worktree.join(TICKET_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(worktree.join(&rel), content).map_err(|e| format!("{rel}: {e}"))?;
    Ok(rel)
}

// ---------- HTTP ----------

fn api_url(site: &str, path: &str) -> R<Url> {
    Url::parse(&format!("{site}/rest/api/3{path}")).map_err(|e| e.to_string())
}

fn checked_key(key: &str) -> R<&str> {
    if is_issue_key(key) {
        Ok(key)
    } else {
        Err(format!("Not an issue key: {key}"))
    }
}

/// First message of a Jira error body (`errorMessages` or `errors`), if any.
fn error_message(body: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let first = v
        .get("errorMessages")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().find_map(Value::as_str))
        .map(str::to_string)
        .or_else(|| {
            v.get("errors")
                .and_then(Value::as_object)
                .and_then(|o| o.values().find_map(Value::as_str))
                .map(str::to_string)
        })?;
    Some(first.chars().take(200).collect())
}

/// Sends a request; `Ok(None)` for 404, an error text for other failures.
async fn send(client: &Client, auth: &Auth, method: Method, url: Url, body: Option<&Value>) -> R<Option<Vec<u8>>> {
    let host = url.host_str().unwrap_or("").to_string();
    let mut req = client
        .request(method, url)
        .header("Accept", "application/json")
        .basic_auth(&auth.email, Some(&auth.token));
    if let Some(b) = body {
        req = req.json(b);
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
    if res.content_length().is_some_and(|n| n as usize > MAX_BODY) {
        return Err(format!("{host}: response too large"));
    }
    let bytes = res.bytes().await.map_err(|_| format!("{host}: connection failed"))?;
    if bytes.len() > MAX_BODY {
        return Err(format!("{host}: response too large"));
    }
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        let detail = error_message(&bytes).map(|m| format!(": {m}")).unwrap_or_default();
        return Err(match status {
            StatusCode::UNAUTHORIZED => format!("{host}: e-mail or API token rejected (401)"),
            StatusCode::FORBIDDEN => format!("{host}: access denied (403){detail}"),
            s => format!("{host}: HTTP {}{detail}", s.as_u16()),
        });
    }
    Ok(Some(bytes.to_vec()))
}

fn parse<T: DeserializeOwned>(host: &str, body: &[u8]) -> R<T> {
    serde_json::from_slice(body).map_err(|_| format!("{host}: unexpected answer (is this a Jira Cloud site?)"))
}

async fn get_opt<T: DeserializeOwned>(client: &Client, auth: &Auth, url: Url) -> R<Option<T>> {
    let host = url.host_str().unwrap_or("").to_string();
    match send(client, auth, Method::GET, url, None).await? {
        Some(body) => parse(&host, &body).map(Some),
        None => Ok(None),
    }
}

async fn get<T: DeserializeOwned>(client: &Client, auth: &Auth, url: Url) -> R<T> {
    let host = url.host_str().unwrap_or("").to_string();
    get_opt(client, auth, url)
        .await?
        .ok_or_else(|| format!("{host}: not found (404)"))
}

async fn post(client: &Client, auth: &Auth, url: Url, body: &Value) -> R<Vec<u8>> {
    let host = url.host_str().unwrap_or("").to_string();
    send(client, auth, Method::POST, url, Some(body))
        .await?
        .ok_or_else(|| format!("{host}: not found (404)"))
}

/// `GET /myself`: the token's user.
pub async fn myself(client: &Client, auth: &Auth) -> R<JiraUser> {
    let u: ApiUser = get(client, auth, api_url(&auth.site, "/myself")?).await?;
    if u.account_id.is_empty() {
        return Err(format!("{}: unexpected answer (is this a Jira Cloud site?)", auth.site));
    }
    Ok(JiraUser {
        account_id: u.account_id,
        display_name: u.display_name,
    })
}

/// Keys of all projects the user can see (`GET /project/search`, paged).
pub async fn project_keys(client: &Client, auth: &Auth) -> R<HashSet<String>> {
    let mut keys = HashSet::new();
    let mut start = 0;
    for _ in 0..MAX_PAGES {
        let mut url = api_url(&auth.site, "/project/search")?;
        url.query_pairs_mut()
            .append_pair("startAt", &start.to_string())
            .append_pair("maxResults", "100");
        let page: ApiPage<ApiProject> = get(client, auth, url).await?;
        let n = page.values.len();
        keys.extend(page.values.into_iter().map(|p| p.key));
        start += n;
        if n == 0 || page.is_last.unwrap_or(true) || page.total.is_some_and(|t| start >= t) {
            break;
        }
    }
    Ok(keys)
}

/// One issue with the chip fields (`None`: it does not exist or is not visible).
pub async fn issue(client: &Client, auth: &Auth, key: &str) -> R<Option<Issue>> {
    let mut url = api_url(&auth.site, &format!("/issue/{}", checked_key(key)?))?;
    url.query_pairs_mut().append_pair("fields", ISSUE_FIELDS);
    let i: Option<ApiIssue> = get_opt(client, auth, url).await?;
    Ok(i.map(|i| issue_of(&auth.site, i)))
}

/// An issue and its description as Markdown.
pub async fn issue_with_description(client: &Client, auth: &Auth, key: &str) -> R<(Issue, String)> {
    let mut url = api_url(&auth.site, &format!("/issue/{}", checked_key(key)?))?;
    url.query_pairs_mut()
        .append_pair("fields", &format!("{ISSUE_FIELDS},description"));
    let mut i: ApiIssue = get(client, auth, url).await?;
    let description = i
        .fields
        .description
        .take()
        .map(|d| jira_adf::to_markdown(&d))
        .unwrap_or_default();
    Ok((issue_of(&auth.site, i), description))
}

/// Issues found by [`search_jql`] (`POST /search/jql`); an exact key is looked up directly.
pub async fn search(client: &Client, auth: &Auth, query: &str) -> R<Vec<Issue>> {
    let body = json!({
        "jql": search_jql(query),
        "maxResults": 30,
        "fields": ISSUE_FIELDS.split(',').collect::<Vec<_>>(),
    });
    let host = auth.site.clone();
    let res = post(client, auth, api_url(&auth.site, "/search/jql")?, &body).await?;
    let found: ApiSearch = parse(&host, &res)?;
    let mut issues: Vec<Issue> = found.issues.into_iter().map(|i| issue_of(&auth.site, i)).collect();
    let q = query.trim().to_ascii_uppercase();
    if is_issue_key(&q) && !issues.iter().any(|i| i.key == q) {
        if let Ok(Some(i)) = issue(client, auth, &q).await {
            issues.insert(0, i);
        }
    }
    Ok(issues)
}

/// Issues matching a JQL query as given (`POST /search/jql`), at most `max`, in the query's order.
pub async fn search_jql_raw(client: &Client, auth: &Auth, jql: &str, max: usize) -> R<Vec<Issue>> {
    let body = json!({
        "jql": jql,
        "maxResults": max.clamp(1, 100),
        "fields": ISSUE_FIELDS.split(',').collect::<Vec<_>>(),
    });
    let host = auth.site.clone();
    let res = post(client, auth, api_url(&auth.site, "/search/jql")?, &body).await?;
    let found: ApiSearch = parse(&host, &res)?;
    Ok(found.issues.into_iter().map(|i| issue_of(&auth.site, i)).collect())
}

/// Transitions the user may run on the issue now.
pub async fn transitions(client: &Client, auth: &Auth, key: &str) -> R<Vec<Transition>> {
    let t: ApiTransitions = get(
        client,
        auth,
        api_url(&auth.site, &format!("/issue/{}/transitions", checked_key(key)?))?,
    )
    .await?;
    Ok(transitions_of(t))
}

/// Runs a transition by id.
pub async fn run_transition(client: &Client, auth: &Auth, key: &str, id: &str) -> R<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("Not a transition id: {id}"));
    }
    let url = api_url(&auth.site, &format!("/issue/{}/transitions", checked_key(key)?))?;
    post(client, auth, url, &json!({ "transition": { "id": id } })).await?;
    Ok(())
}

/// Moves the issue to the status named `target` (see [`pick_transition`]).
pub async fn transition_to(client: &Client, auth: &Auth, key: &str, target: &str) -> R<Transition> {
    let list = transitions(client, auth, key).await?;
    let t = pick_transition(&list, target)
        .cloned()
        .ok_or_else(|| format!("{key}: no transition to \"{target}\" available"))?;
    run_transition(client, auth, key, &t.id).await?;
    Ok(t)
}

/// All comments, oldest first.
pub async fn comments(client: &Client, auth: &Auth, key: &str) -> R<Vec<Comment>> {
    let mut out = Vec::new();
    for _ in 0..MAX_PAGES {
        let mut url = api_url(&auth.site, &format!("/issue/{}/comment", checked_key(key)?))?;
        url.query_pairs_mut()
            .append_pair("startAt", &out.len().to_string())
            .append_pair("maxResults", "100")
            .append_pair("orderBy", "created");
        let page: ApiComments = get(client, auth, url).await?;
        let n = page.comments.len();
        out.extend(page.comments.into_iter().map(comment_of));
        if n == 0 || out.len() >= page.total {
            break;
        }
    }
    Ok(out)
}

/// Adds a comment written as plain, Markdown-ish text; returns its id.
pub async fn add_comment(client: &Client, auth: &Auth, key: &str, text: &str) -> R<String> {
    if text.trim().is_empty() {
        return Err("The comment is empty".into());
    }
    add_comment_adf(client, auth, key, jira_adf::from_text(text)).await
}

/// Adds a comment given as an ADF document; returns its id.
pub async fn add_comment_adf(client: &Client, auth: &Auth, key: &str, body: Value) -> R<String> {
    let url = api_url(&auth.site, &format!("/issue/{}/comment", checked_key(key)?))?;
    let res = post(client, auth, url, &json!({ "body": body })).await?;
    #[derive(Deserialize)]
    struct Created {
        id: String,
    }
    let c: Created = parse(&auth.site, &res)?;
    Ok(c.id)
}

/// The issue's whole changelog, oldest first.
async fn changelog(client: &Client, auth: &Auth, key: &str) -> R<Vec<ApiHistory>> {
    let mut out = Vec::new();
    for _ in 0..MAX_PAGES {
        let mut url = api_url(&auth.site, &format!("/issue/{}/changelog", checked_key(key)?))?;
        url.query_pairs_mut()
            .append_pair("startAt", &out.len().to_string())
            .append_pair("maxResults", "100");
        let page: ApiPage<ApiHistory> = get(client, auth, url).await?;
        let n = page.values.len();
        out.extend(page.values);
        if n == 0 || page.is_last.unwrap_or(true) || page.total.is_some_and(|t| out.len() >= t) {
            break;
        }
    }
    Ok(out)
}

/// Who added `label` to the issue most recently (from the changelog); `None` if no entry says.
pub async fn label_author(client: &Client, auth: &Auth, key: &str, label: &str) -> R<Option<JiraUser>> {
    Ok(label_added_by(&changelog(client, auth, key).await?, label))
}

// ---------- state ----------

type ProjectKeys = Arc<HashSet<String>>;

/// Jira caches: project keys by site, the issue of a branch.
#[derive(Default)]
pub struct JiraState {
    projects: Mutex<HashMap<String, (Instant, ProjectKeys)>>,
    issues: Mutex<HashMap<String, (Instant, Option<Issue>)>>,
}

impl JiraState {
    fn clear(&self) {
        self.projects.lock().unwrap().clear();
        self.issues.lock().unwrap().clear();
    }
}

type Jira<'a> = State<'a, Arc<JiraState>>;

pub(crate) async fn auth_of(s: &Arc<Integrations>, site: String) -> R<Auth> {
    let s = s.clone();
    blocking(move || s.jira_auth_required(&site)).await
}

async fn cached_projects(s: &Integrations, j: &JiraState, auth: &Auth) -> R<Arc<HashSet<String>>> {
    if let Some((at, keys)) = j.projects.lock().unwrap().get(&auth.site) {
        if at.elapsed() < PROJECTS_TTL {
            return Ok(keys.clone());
        }
    }
    let keys = Arc::new(project_keys(&s.client, auth).await?);
    j.projects
        .lock()
        .unwrap()
        .insert(auth.site.clone(), (Instant::now(), keys.clone()));
    Ok(keys)
}

// ---------- commands ----------

#[tauri::command]
pub async fn jira_sites(s: Shared<'_>) -> R<Vec<JiraSiteView>> {
    let s = s.inner().clone();
    blocking(move || Ok(s.jira_view())).await
}

#[tauri::command]
pub async fn jira_save_site(
    s: Shared<'_>,
    j: Jira<'_>,
    site: String,
    email: String,
    token: Option<String>,
) -> R<JiraSiteView> {
    let s = s.inner().clone();
    j.clear();
    blocking(move || s.save_jira(&site, &email, token.as_deref())).await
}

#[tauri::command]
pub async fn jira_remove_site(s: Shared<'_>, j: Jira<'_>, site: String) -> R<()> {
    let s = s.inner().clone();
    j.clear();
    blocking(move || s.remove_jira(&site)).await
}

/// `GET /myself`; stores the account id (to tell the user's own issues and labels apart) and
/// returns the display name.
#[tauri::command]
pub async fn jira_test(s: Shared<'_>, site: String) -> R<String> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    let me = myself(&s.client, &auth).await?;
    {
        let (s, site, id) = (s.clone(), auth.site.clone(), me.account_id.clone());
        blocking(move || s.set_jira_account_id(&site, &id)).await?;
    }
    Ok(me.display_name)
}

/// The issue a branch name refers to, on the first configured site that has its project.
/// Without a site or a key-like part in the name, nothing is requested.
#[tauri::command]
pub async fn jira_worktree(s: Shared<'_>, j: Jira<'_>, branch: String, fresh: bool) -> R<Option<Issue>> {
    let s = s.inner().clone();
    let sites = s.jira_sites();
    if sites.is_empty() || key_candidates(&branch).is_empty() {
        return Ok(None);
    }
    if !fresh {
        if let Some((at, issue)) = j.issues.lock().unwrap().get(&branch) {
            if at.elapsed() < CACHE_TTL {
                return Ok(issue.clone());
            }
        }
    }
    let mut found = None;
    for site in sites {
        let auth = {
            let s = s.clone();
            blocking(move || s.jira_auth(&site.site)).await?
        };
        let Some(auth) = auth else { continue };
        let projects = cached_projects(&s, &j, &auth).await?;
        if let Some(key) = issue_key(&branch, &projects) {
            found = issue(&s.client, &auth, &key).await?;
            break;
        }
    }
    j.issues.lock().unwrap().insert(branch, (Instant::now(), found.clone()));
    Ok(found)
}

/// Issues for "new worktree from ticket" on all sites with a token, own open ones first.
#[tauri::command]
pub async fn jira_search(s: Shared<'_>, query: String) -> R<Vec<Issue>> {
    let s = s.inner().clone();
    let mut all = Vec::new();
    let mut first_error = None;
    for site in s.jira_sites() {
        let auth = {
            let (s, site) = (s.clone(), site.site.clone());
            blocking(move || s.jira_auth(&site)).await?
        };
        let Some(auth) = auth else { continue };
        match search(&s.client, &auth, &query).await {
            Ok(found) => all.extend(own_open_first(found, site.account_id.as_deref())),
            Err(e) => first_error = first_error.or(Some(e)),
        }
    }
    match first_error {
        Some(e) if all.is_empty() => Err(e),
        _ => Ok(all),
    }
}

#[tauri::command]
pub async fn jira_transitions(s: Shared<'_>, site: String, key: String) -> R<Vec<Transition>> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    transitions(&s.client, &auth, &key).await
}

#[tauri::command]
pub async fn jira_transition(s: Shared<'_>, j: Jira<'_>, site: String, key: String, id: String) -> R<()> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    run_transition(&s.client, &auth, &key, &id).await?;
    j.issues.lock().unwrap().clear();
    Ok(())
}

/// Moves an issue to a status by its name (for automations).
#[tauri::command]
pub async fn jira_transition_to(
    s: Shared<'_>,
    j: Jira<'_>,
    site: String,
    key: String,
    status: String,
) -> R<Transition> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    let t = transition_to(&s.client, &auth, &key, &status).await?;
    j.issues.lock().unwrap().clear();
    Ok(t)
}

#[tauri::command]
pub async fn jira_comments(s: Shared<'_>, site: String, key: String) -> R<Vec<Comment>> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    comments(&s.client, &auth, &key).await
}

#[tauri::command]
pub async fn jira_add_comment(s: Shared<'_>, site: String, key: String, text: String) -> R<String> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    add_comment(&s.client, &auth, &key, &text).await
}

#[tauri::command]
pub async fn jira_label_author(s: Shared<'_>, site: String, key: String, label: String) -> R<Option<JiraUser>> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    label_author(&s.client, &auth, &key, &label).await
}

/// Fetches the issue and writes its description to `.shellharbor/ticket-<KEY>.md` in the worktree.
#[tauri::command]
pub async fn jira_ticket_file(s: Shared<'_>, site: String, key: String, worktree: String) -> R<TicketFile> {
    let s = s.inner().clone();
    let auth = auth_of(&s, site).await?;
    let (issue, description) = issue_with_description(&s.client, &auth, &key).await?;
    let content = ticket_markdown(&issue, &description);
    let k = issue.key.clone();
    let path = blocking(move || write_ticket_file(Path::new(&worktree), &k, &content)).await?;
    Ok(TicketFile {
        path,
        key: issue.key,
        summary: issue.summary,
        url: issue.url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::Secrets;

    #[derive(Default)]
    struct Memory(Mutex<HashMap<String, String>>);

    impl Secrets for Memory {
        fn get(&self, account: &str) -> R<Option<String>> {
            Ok(self.0.lock().unwrap().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> R<()> {
            self.0.lock().unwrap().insert(account.into(), secret.into());
            Ok(())
        }
        fn delete(&self, account: &str) -> R<()> {
            self.0.lock().unwrap().remove(account);
            Ok(())
        }
    }

    const SITE: &str = "https://example.atlassian.net";

    #[test]
    fn normalizes_sites() {
        for input in [
            "example",
            "example.atlassian.net",
            "https://Example.atlassian.net/",
            " https://example.atlassian.net/jira/software/projects ",
        ] {
            assert_eq!(normalize_site(input).unwrap(), SITE, "{input}");
        }
        for bad in [
            "",
            "http://example.atlassian.net",
            "https://jira.example.com",
            "https://user:pw@example.atlassian.net",
            "https://example.atlassian.net:8443",
            "https://a.b.atlassian.net",
            "https://atlassian.net",
        ] {
            assert!(normalize_site(bad).is_err(), "{bad}");
        }
        assert_eq!(jira_account(SITE), "jira:example.atlassian.net");
    }

    #[test]
    fn keeps_sites_in_the_file_and_tokens_only_in_the_credential_store() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("integrations.json");
        let secrets = Arc::new(Memory::default());
        let s = Integrations::with_secrets(file.clone(), secrets.clone());
        assert!(s.save_jira("example", "", Some("t")).is_err(), "e-mail required");
        assert!(secrets.0.lock().unwrap().is_empty());
        assert!(s.save_jira("example", "dev@example.com", Some("a b")).is_err());

        let v = s.save_jira("example", " dev@example.com ", Some(" tok-1 ")).unwrap();
        assert_eq!(
            v,
            JiraSiteView {
                site: SITE.into(),
                email: "dev@example.com".into(),
                token_set: true,
                account_id: None
            }
        );
        assert_eq!(
            secrets
                .0
                .lock()
                .unwrap()
                .get("jira:example.atlassian.net")
                .map(String::as_str),
            Some("tok-1")
        );
        s.set_jira_account_id(SITE, "acc-1").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("tok-1"));
        assert!(text.contains("\"accountId\": \"acc-1\""));

        // Reloaded: same view; a new e-mail forgets the account id.
        let loaded = Integrations::with_secrets(file.clone(), secrets.clone());
        assert_eq!(loaded.jira_view()[0].account_id.as_deref(), Some("acc-1"));
        let v = loaded.save_jira(SITE, "other@example.com", None).unwrap();
        assert_eq!((v.email.as_str(), v.account_id), ("other@example.com", None));
        assert_eq!(loaded.jira_view().len(), 1);

        loaded.remove_jira(SITE).unwrap();
        assert!(secrets.0.lock().unwrap().is_empty());
        assert!(loaded.jira_view().is_empty());
        assert!(loaded.jira_auth(SITE).is_err());
    }

    #[test]
    fn finds_issue_keys_in_branch_names() {
        assert_eq!(key_candidates("feature/ABC-123-foo"), vec!["ABC-123"]);
        assert_eq!(key_candidates("claude/abc-123"), vec!["ABC-123"]);
        assert_eq!(key_candidates("ABC-1"), vec!["ABC-1"]);
        assert_eq!(key_candidates("fix/x_2-7_and-DEMO-12"), vec!["X_2-7", "DEMO-12"]);
        assert_eq!(key_candidates("release-2024-01"), vec!["RELEASE-2024"]);
        assert!(key_candidates("main").is_empty());
        assert!(key_candidates("feature/abc-12x").is_empty());
        assert!(key_candidates("feature/1abc-12").is_empty());
        assert!(key_candidates("feature/abc-").is_empty());

        let projects: HashSet<String> = ["ABC", "DEMO"].into_iter().map(String::from).collect();
        assert_eq!(issue_key("feature/ABC-123-foo", &projects).as_deref(), Some("ABC-123"));
        assert_eq!(issue_key("claude/abc-123", &projects).as_deref(), Some("ABC-123"));
        assert_eq!(issue_key("release-2024-01", &projects), None);
        assert_eq!(
            issue_key("hotfix/utf-8-then-demo-4", &projects).as_deref(),
            Some("DEMO-4")
        );
        assert_eq!(issue_key("feature/XYZ-1", &projects), None);

        assert!(is_issue_key("A_1-10"));
        assert!(!is_issue_key("abc-1"));
        assert!(!is_issue_key("ABC-"));
        assert!(!is_issue_key("ABC-1/../x"));
    }

    fn fixture_issue() -> Issue {
        let i: ApiIssue = serde_json::from_str(include_str!("fixtures/jira_issue.json")).unwrap();
        issue_of(SITE, i)
    }

    #[test]
    fn maps_an_issue() {
        assert_eq!(
            fixture_issue(),
            Issue {
                site: SITE.into(),
                key: "DEMO-12".into(),
                url: format!("{SITE}/browse/DEMO-12"),
                summary: "Checkout: validate the address form".into(),
                status: "In Progress".into(),
                category: "indeterminate".into(),
                issue_type: "Story".into(),
                priority: Some("High".into()),
                assignee: Some(JiraUser {
                    account_id: "acc-dev".into(),
                    display_name: "Dev Example".into()
                }),
            }
        );
        let bare: ApiIssue =
            serde_json::from_str(r#"{"key":"DEMO-1","fields":{"summary":"x","assignee":null}}"#).unwrap();
        let bare = issue_of(SITE, bare);
        assert_eq!(
            (bare.category.as_str(), bare.assignee, bare.priority),
            ("undefined", None, None)
        );
    }

    #[test]
    fn maps_and_picks_transitions() {
        let t: ApiTransitions = serde_json::from_str(include_str!("fixtures/jira_transitions.json")).unwrap();
        let list = transitions_of(t);
        assert_eq!(
            list,
            vec![
                Transition {
                    id: "11".into(),
                    name: "Back to backlog".into(),
                    to: "To Do".into(),
                    category: "new".into()
                },
                Transition {
                    id: "31".into(),
                    name: "Ready for review".into(),
                    to: "In Review".into(),
                    category: "indeterminate".into()
                },
                Transition {
                    id: "41".into(),
                    name: "Done".into(),
                    to: "Closed".into(),
                    category: "done".into()
                },
            ]
        );
        // By target status first, then by transition name; the unavailable one is gone.
        assert_eq!(pick_transition(&list, "in review").map(|t| t.id.as_str()), Some("31"));
        assert_eq!(pick_transition(&list, "Done").map(|t| t.id.as_str()), Some("41"));
        assert_eq!(pick_transition(&list, "closed").map(|t| t.id.as_str()), Some("41"));
        assert!(pick_transition(&list, "Blocked").is_none());
    }

    #[test]
    fn finds_who_added_a_label() {
        let page: ApiPage<ApiHistory> = serde_json::from_str(include_str!("fixtures/jira_changelog.json")).unwrap();
        // "ai-ready" was added by Alex, removed by Sam and added again by Robin.
        assert_eq!(
            label_added_by(&page.values, "ai-ready"),
            Some(JiraUser {
                account_id: "acc-robin".into(),
                display_name: "Robin Example".into()
            })
        );
        assert_eq!(
            label_added_by(&page.values, "frontend").map(|u| u.account_id),
            Some("acc-alex".into())
        );
        // Only whole labels count.
        assert!(label_added_by(&page.values, "ai").is_none());
        assert!(label_added_by(&page.values, "backend").is_none());
    }

    #[test]
    fn maps_comments() {
        let c: ApiComments = serde_json::from_str(include_str!("fixtures/jira_comments.json")).unwrap();
        assert_eq!(c.total, 2);
        let list: Vec<Comment> = c.comments.into_iter().map(comment_of).collect();
        assert_eq!(list[0].markdown, "Looks good, see `checkout.ts`.");
        assert_eq!(list[0].author.as_ref().unwrap().display_name, "Alex Example");
        assert_eq!(list[1].markdown, "- first\n- second");
        assert_eq!(list[1].author, None);
    }

    #[test]
    fn search_queries_and_order() {
        assert_eq!(
            search_jql("  "),
            "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC"
        );
        assert_eq!(
            search_jql("address \"form\" OR (x)"),
            "text ~ \"address form OR x\" AND statusCategory != Done ORDER BY updated DESC"
        );
        let mut mine = fixture_issue();
        mine.key = "DEMO-2".into();
        let mut done = mine.clone();
        done.key = "DEMO-3".into();
        done.category = "done".into();
        let mut other = mine.clone();
        other.key = "DEMO-1".into();
        other.assignee = None;
        let keys = |v: Vec<Issue>| v.into_iter().map(|i| i.key).collect::<Vec<_>>();
        let list = vec![other.clone(), done.clone(), mine.clone()];
        assert_eq!(
            keys(own_open_first(list.clone(), Some("acc-dev"))),
            ["DEMO-2", "DEMO-1", "DEMO-3"]
        );
        assert_eq!(keys(own_open_first(list, None)), ["DEMO-1", "DEMO-3", "DEMO-2"]);
    }

    #[test]
    fn writes_the_ticket_markdown() {
        let md = ticket_markdown(&fixture_issue(), "Some **text**.");
        assert!(md.starts_with(&format!(
            "# DEMO-12: Checkout: validate the address form\n\n{SITE}/browse/DEMO-12\n\nStatus: In Progress · Type: Story · Priority: High\n\n## Description\n\nSome **text**.\n"
        )));
        assert!(ticket_markdown(&fixture_issue(), " ").contains("_No description._"));
    }

    #[test]
    fn writes_the_ticket_file_into_a_linked_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let r = repo.to_string_lossy().to_string();
        let git = |args: &[&str]| crate::git::git(&r, args).unwrap();
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "T"]);
        git(&["commit", "-q", "--allow-empty", "-m", "x"]);
        let wt = dir.path().join("wt");
        git(&["worktree", "add", "-q", "-b", "feature/DEMO-12", &wt.to_string_lossy()]);

        let rel = write_ticket_file(&wt, "DEMO-12", "# hi\n").unwrap();
        assert_eq!(rel, ".shellharbor/ticket-DEMO-12.md");
        assert_eq!(std::fs::read_to_string(wt.join(&rel)).unwrap(), "# hi\n");
        // Nothing is excluded from git: the user decides whether to commit the folder.
        assert!(
            !repo.join(".git/info/exclude").exists()
                || !std::fs::read_to_string(repo.join(".git/info/exclude"))
                    .unwrap()
                    .contains(".shellharbor")
        );
        assert!(!wt.join(".gitignore").exists());
        let status = crate::git::git(&wt.to_string_lossy(), &["status", "--porcelain"]).unwrap();
        assert_eq!(status.trim(), "?? .shellharbor/");
        write_ticket_file(&wt, "DEMO-12", "# again\n").unwrap();
        assert_eq!(std::fs::read_to_string(wt.join(&rel)).unwrap(), "# again\n");

        assert!(write_ticket_file(&wt, "../x", "").is_err());
        assert!(write_ticket_file(Path::new("relative"), "DEMO-1", "").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn ticket_file_does_not_follow_links() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let (wt, rc) = (dir.path().join("wt"), dir.path().join("rc"));
        std::fs::create_dir_all(wt.join(TICKET_DIR)).unwrap();
        std::fs::write(&rc, "keep\n").unwrap();
        symlink(&rc, wt.join(TICKET_DIR).join("ticket-DEMO-1.md")).unwrap();
        assert!(write_ticket_file(&wt, "DEMO-1", "# x\n").is_err());
        assert_eq!(std::fs::read_to_string(&rc).unwrap(), "keep\n");

        let (other, out) = (dir.path().join("other"), dir.path().join("out"));
        std::fs::create_dir_all(&other).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        symlink(&out, other.join(TICKET_DIR)).unwrap();
        assert!(write_ticket_file(&other, "DEMO-1", "# x\n").is_err());
        assert!(std::fs::read_dir(&out).unwrap().next().is_none());
    }

    #[test]
    fn reads_jira_error_messages() {
        assert_eq!(
            error_message(br#"{"errorMessages":["Issue does not exist"],"errors":{}}"#).as_deref(),
            Some("Issue does not exist")
        );
        assert_eq!(
            error_message(br#"{"errorMessages":[],"errors":{"comment":"Comment body can not be empty!"}}"#).as_deref(),
            Some("Comment body can not be empty!")
        );
        assert_eq!(error_message(b"<html>"), None);
    }
}
