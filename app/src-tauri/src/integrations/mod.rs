//! Opt-in integrations with servers the user configures (Gitea now, Jira later).
//!
//! * Non-secret settings (host URLs) live in `integrations.json` in the state folder.
//! * Tokens live only in the OS credential store (service `ShellHarbor`, account
//!   `gitea:<host>` / `jira:<site>`); they are never written to files or logs and never sent
//!   to the web view, which only learns whether one is set.
//! * HTTP goes only to configured hosts, over rustls, with timeouts and without redirects to
//!   other hosts. Nothing is contacted while no host is configured.

pub mod automation;
pub mod automation_run;
pub mod gitea;
pub mod jira;
pub mod jira_adf;
pub mod pulls;
pub mod remote;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

type R<T> = Result<T, String>;

/// Service name of all entries in the OS credential store.
const KEYRING_SERVICE: &str = "ShellHarbor";
/// Results younger than this are served from memory (several windows poll the same worktrees).
const CACHE_TTL: Duration = Duration::from_secs(20);

// ---------- settings file ----------

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default)]
    pub gitea: Vec<GiteaHost>,
    /// Jira Cloud sites, see `jira.rs`.
    #[serde(default)]
    pub jira: Vec<JiraSite>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct GiteaHost {
    /// Normalised base URL, see [`remote::normalize_base`].
    pub url: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct JiraSite {
    pub site: String,
    #[serde(default)]
    pub email: String,
    /// Of the token's user, from the last successful test (to recognise the user's own changes).
    #[serde(default, rename = "accountId", skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

fn load_config(file: &PathBuf) -> Config {
    std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_config(file: &PathBuf, c: &Config) -> R<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(c).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, file).map_err(|e| e.to_string())
}

// ---------- secrets ----------

/// The credential store; tests use an in-memory one.
pub trait Secrets: Send + Sync {
    fn get(&self, account: &str) -> R<Option<String>>;
    fn set(&self, account: &str, secret: &str) -> R<()>;
    fn delete(&self, account: &str) -> R<()>;
}

/// macOS Keychain, Windows Credential Manager, Secret Service on Linux.
pub struct OsKeyring;

impl Secrets for OsKeyring {
    fn get(&self, account: &str) -> R<Option<String>> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(keyring_error)?;
        match entry.get_password() {
            Ok(p) => Ok(Some(p)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keyring_error(e)),
        }
    }
    fn set(&self, account: &str, secret: &str) -> R<()> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(keyring_error)?;
        entry.set_password(secret).map_err(keyring_error)
    }
    fn delete(&self, account: &str) -> R<()> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(keyring_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keyring_error(e)),
        }
    }
}

/// Error text without the secret: variants that carry stored bytes are not printed.
fn keyring_error(e: keyring::Error) -> String {
    match e {
        keyring::Error::BadEncoding(_) | keyring::Error::BadDataFormat(..) => {
            "Credential store: the stored token is unreadable".into()
        }
        keyring::Error::NoDefaultStore | keyring::Error::NoStorageAccess(_) | keyring::Error::PlatformFailure(_) => {
            format!("Credential store not available: {e}")
        }
        other => format!("Credential store: {other}"),
    }
}

pub fn gitea_account(base: &str) -> String {
    format!("gitea:{}", remote::base_key(base))
}

// ---------- state ----------

/// One configured Gitea host as the UI sees it: never the token itself.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GiteaHostView {
    pub url: String,
    pub token_set: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationsView {
    pub gitea: Vec<GiteaHostView>,
}

/// Pull request and CI state of a worktree's branch on its Gitea host.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ForgeInfo {
    pub host: String,
    /// `owner/repo`.
    pub repo: String,
    pub branch: String,
    pub pr: Option<gitea::PullInfo>,
    pub ci: Option<gitea::CiInfo>,
}

/// A result and when it was fetched, by worktree path and branch.
type Cached = (Instant, Option<ForgeInfo>);

pub struct Integrations {
    file: PathBuf,
    config: Mutex<Config>,
    secrets: Arc<dyn Secrets>,
    /// Tokens read from the credential store, by account (`None`: none stored).
    tokens: Mutex<HashMap<String, Option<String>>>,
    cache: Mutex<HashMap<(String, String), Cached>>,
    client: reqwest::Client,
}

/// Same scheme, host and port: the only redirects followed (e.g. a trailing slash). A redirect
/// to another host stops, so the token never leaves the configured host.
fn same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

fn http_client() -> reqwest::Client {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        let first = attempt.previous().first().cloned();
        if attempt.previous().len() > 3 {
            attempt.error("too many redirects")
        } else if first.is_some_and(|f| same_origin(&f, attempt.url())) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    });
    reqwest::Client::builder()
        .user_agent(concat!("ShellHarbor/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .redirect(policy)
        .build()
        .expect("HTTP client")
}

impl Integrations {
    pub fn load(file: PathBuf) -> Self {
        Self::with_secrets(file, Arc::new(OsKeyring))
    }

    pub fn with_secrets(file: PathBuf, secrets: Arc<dyn Secrets>) -> Self {
        let config = load_config(&file);
        Integrations {
            file,
            config: Mutex::new(config),
            secrets,
            tokens: Mutex::new(HashMap::new()),
            cache: Mutex::new(HashMap::new()),
            client: http_client(),
        }
    }

    fn gitea_bases(&self) -> Vec<String> {
        self.config
            .lock()
            .unwrap()
            .gitea
            .iter()
            .map(|h| h.url.clone())
            .collect()
    }

    /// The stored token of a host (memory first, then the credential store).
    fn token(&self, base: &str) -> R<Option<String>> {
        let account = gitea_account(base);
        if let Some(t) = self.tokens.lock().unwrap().get(&account) {
            return Ok(t.clone());
        }
        let t = self.secrets.get(&account)?;
        self.tokens.lock().unwrap().insert(account, t.clone());
        Ok(t)
    }

    pub fn view(&self) -> IntegrationsView {
        IntegrationsView {
            gitea: self
                .gitea_bases()
                .into_iter()
                .map(|url| {
                    let token_set = self.token(&url).ok().flatten().is_some();
                    GiteaHostView { url, token_set }
                })
                .collect(),
        }
    }

    /// Adds a host (or keeps it) and stores a new token if one is given.
    pub fn save_gitea(&self, url: &str, token: Option<&str>) -> R<GiteaHostView> {
        let base = remote::normalize_base(url)?;
        if let Some(t) = token.map(str::trim).filter(|t| !t.is_empty()) {
            if t.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err("The token contains spaces or line breaks".into());
            }
            let account = gitea_account(&base);
            self.secrets.set(&account, t)?;
            self.tokens.lock().unwrap().insert(account, Some(t.to_string()));
        }
        {
            let mut c = self.config.lock().unwrap();
            if !c.gitea.iter().any(|h| h.url == base) {
                c.gitea.push(GiteaHost { url: base.clone() });
                save_config(&self.file, &c)?;
            }
        }
        self.cache.lock().unwrap().clear();
        let token_set = self.token(&base)?.is_some();
        Ok(GiteaHostView { url: base, token_set })
    }

    /// Removes a host and its token.
    pub fn remove_gitea(&self, url: &str) -> R<()> {
        let account = gitea_account(url);
        self.secrets.delete(&account)?;
        self.tokens.lock().unwrap().remove(&account);
        let mut c = self.config.lock().unwrap();
        c.gitea.retain(|h| h.url != url);
        save_config(&self.file, &c)?;
        self.cache.lock().unwrap().clear();
        Ok(())
    }

    fn configured(&self, url: &str) -> R<String> {
        self.gitea_bases()
            .into_iter()
            .find(|b| b == url)
            .ok_or_else(|| "Host is not configured".to_string())
    }
}

// ---------- commands ----------

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

type Shared<'a> = State<'a, Arc<Integrations>>;

/// Configured hosts and whether a token is stored for each. Reads the credential store, so it
/// runs off the main thread.
#[tauri::command]
pub async fn integrations_list(s: Shared<'_>) -> R<IntegrationsView> {
    let s = s.inner().clone();
    blocking(move || Ok(s.view())).await
}

#[tauri::command]
pub async fn gitea_save_host(s: Shared<'_>, url: String, token: Option<String>) -> R<GiteaHostView> {
    let s = s.inner().clone();
    blocking(move || s.save_gitea(&url, token.as_deref())).await
}

#[tauri::command]
pub async fn gitea_remove_host(s: Shared<'_>, url: String) -> R<()> {
    let s = s.inner().clone();
    blocking(move || s.remove_gitea(&url)).await
}

/// `GET /api/v1/user` on a configured host: the login the token belongs to.
#[tauri::command]
pub async fn gitea_test(s: Shared<'_>, url: String) -> R<String> {
    let s = s.inner().clone();
    let (base, token) = {
        let s = s.clone();
        blocking(move || {
            let base = s.configured(&url)?;
            let token = s.token(&base)?;
            Ok((base, token))
        })
        .await?
    };
    if token.is_none() {
        return Err("No token stored for this host".into());
    }
    gitea::current_user(&s.client, &base, token.as_deref()).await
}

/// Pull request and CI state of a worktree's branch, if its `origin` is on a configured Gitea
/// host; `None` otherwise (or without any configured host, without touching the network).
/// `fresh` skips the short in-memory cache (after a push or fetch).
#[tauri::command]
pub async fn gitea_worktree(s: Shared<'_>, path: String, branch: String, fresh: bool) -> R<Option<ForgeInfo>> {
    let s = s.inner().clone();
    let bases = s.gitea_bases();
    if bases.is_empty() || branch.is_empty() {
        return Ok(None);
    }
    let key = (path.clone(), branch.clone());
    if !fresh {
        if let Some((at, info)) = s.cache.lock().unwrap().get(&key) {
            if at.elapsed() < CACHE_TTL {
                return Ok(info.clone());
            }
        }
    }
    let found = {
        let (s, path, branch) = (s.clone(), path.clone(), branch.clone());
        blocking(move || {
            let Ok(url) = crate::git::git(&path, &["remote", "get-url", "origin"]) else {
                return Ok(None);
            };
            let Some((base, repo)) = remote::find_host(&bases, url.trim()) else {
                return Ok(None);
            };
            let upstream = crate::git::git(
                &path,
                &["rev-parse", "--verify", "-q", &format!("{branch}@{{upstream}}")],
            )
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
            let token = s.token(base)?;
            Ok(Some((base.to_string(), repo, upstream, token)))
        })
        .await?
    };
    let info = match found {
        None => None,
        Some((base, repo, upstream, token)) => {
            let (pr, ci) =
                gitea::branch_info(&s.client, &base, token.as_deref(), &repo, &branch, upstream.as_deref()).await?;
            Some(ForgeInfo {
                host: base,
                repo: format!("{}/{}", repo.owner, repo.repo),
                branch,
                pr,
                ci,
            })
        }
    };
    s.cache.lock().unwrap().insert(key, (Instant::now(), info.clone()));
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn keeps_hosts_in_the_file_and_tokens_only_in_the_credential_store() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("integrations.json");
        let secrets = Arc::new(Memory::default());
        let s = Integrations::with_secrets(file.clone(), secrets.clone());

        let v = s.save_gitea("Git.Example.com/", Some(" tok-123 ")).unwrap();
        assert_eq!(
            v,
            GiteaHostView {
                url: "https://git.example.com".into(),
                token_set: true
            }
        );
        assert_eq!(
            secrets
                .0
                .lock()
                .unwrap()
                .get("gitea:git.example.com")
                .map(String::as_str),
            Some("tok-123")
        );
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("tok-123"));
        assert!(text.contains("\"jira\""));

        // Again without a token: kept, no duplicate.
        s.save_gitea("https://git.example.com", None).unwrap();
        s.save_gitea("https://example.com/gitea", None).unwrap();
        let loaded = Integrations::with_secrets(file.clone(), secrets.clone());
        assert_eq!(
            loaded.view().gitea,
            vec![
                GiteaHostView {
                    url: "https://git.example.com".into(),
                    token_set: true
                },
                GiteaHostView {
                    url: "https://example.com/gitea".into(),
                    token_set: false
                },
            ]
        );

        loaded.remove_gitea("https://git.example.com").unwrap();
        assert!(secrets.0.lock().unwrap().is_empty());
        assert_eq!(loaded.gitea_bases(), vec!["https://example.com/gitea".to_string()]);
        assert!(loaded.configured("https://git.example.com").is_err());
    }

    #[test]
    fn rejects_bad_urls_and_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let s = Integrations::with_secrets(dir.path().join("i.json"), Arc::new(Memory::default()));
        assert!(s.save_gitea("http://git.example.com", Some("x")).is_err());
        assert!(s.save_gitea("https://git.example.com", Some("a b")).is_err());
        assert!(s.gitea_bases().is_empty());
    }

    #[test]
    fn follows_redirects_only_within_the_origin() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert!(same_origin(
            &u("https://git.example.com/a"),
            &u("https://git.example.com:443/b")
        ));
        assert!(!same_origin(
            &u("https://git.example.com/a"),
            &u("https://evil.example.com/a")
        ));
        assert!(!same_origin(
            &u("https://git.example.com/a"),
            &u("http://git.example.com/a")
        ));
        assert!(!same_origin(
            &u("https://git.example.com/a"),
            &u("https://git.example.com:8443/a")
        ));
    }

    #[test]
    fn credential_accounts_name_the_host() {
        assert_eq!(gitea_account("https://git.example.com"), "gitea:git.example.com");
        assert_eq!(
            gitea_account("https://example.com:8443/gitea"),
            "gitea:example.com:8443/gitea"
        );
    }
}
