//! Git remote URLs and configured hosts: which host and repository a worktree's `origin` is.

use reqwest::Url;

/// A parsed git remote: `https://host/owner/repo.git`, `ssh://git@host:2222/owner/repo.git`
/// or the scp-like `git@host:owner/repo.git`.
#[derive(Debug, Clone, PartialEq)]
pub struct Remote {
    /// `http` or `https`; `None` for ssh and scp-like remotes.
    pub web_scheme: Option<String>,
    /// Lower case.
    pub host: String,
    /// Effective port of an http(s) remote; ssh ports say nothing about the web server.
    pub port: Option<u16>,
    /// Path without leading or trailing slash and without `.git`, e.g. `owner/repo`.
    pub path: String,
}

/// Owner and name of a repository on a host.
#[derive(Debug, Clone, PartialEq)]
pub struct RepoRef {
    pub owner: String,
    pub repo: String,
}

fn clean_path(p: &str) -> String {
    let p = p.trim_matches('/');
    p.strip_suffix(".git").unwrap_or(p).trim_end_matches('/').to_string()
}

pub fn parse_remote(url: &str) -> Option<Remote> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }
    if url.contains("://") {
        let u = Url::parse(url).ok()?;
        let host = u.host_str()?.to_ascii_lowercase();
        let web_scheme = match u.scheme() {
            "http" | "https" => Some(u.scheme().to_string()),
            "ssh" | "git+ssh" | "ssh+git" => None,
            _ => return None,
        };
        let port = if web_scheme.is_some() {
            u.port_or_known_default()
        } else {
            None
        };
        return Some(Remote {
            web_scheme,
            host,
            port,
            path: clean_path(u.path()),
        });
    }
    // scp-like: [user@]host:path. A colon after a slash or a drive letter is a local path.
    let (left, path) = url.split_once(':')?;
    if left.contains('/') || left.contains('\\') || path.starts_with('\\') {
        return None;
    }
    let host = left.rsplit('@').next()?.to_ascii_lowercase();
    if host.len() < 2 || path.is_empty() {
        return None;
    }
    Some(Remote {
        web_scheme: None,
        host,
        port: None,
        path: clean_path(path),
    })
}

/// A configured host's base URL, normalised: http(s), lower-case host, no trailing slash,
/// no query or fragment. Plain `http://` only for the loopback interface, so a token never
/// crosses the network unencrypted.
pub fn normalize_base(input: &str) -> Result<String, String> {
    let input = input.trim();
    let with_scheme = if input.contains("://") {
        input.to_string()
    } else {
        format!("https://{input}")
    };
    let u = Url::parse(&with_scheme).map_err(|_| format!("Not a valid URL: {input}"))?;
    let host = u.host_str().ok_or_else(|| format!("Not a valid URL: {input}"))?;
    match u.scheme() {
        "https" => {}
        "http" if matches!(host, "localhost" | "127.0.0.1" | "[::1]") => {}
        "http" => return Err("Use https:// (plain http only for localhost)".into()),
        _ => return Err(format!("Not an http(s) URL: {input}")),
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("Put the token in the token field, not in the URL".into());
    }
    let mut out = format!("{}://{}", u.scheme(), host.to_ascii_lowercase());
    if let Some(p) = u.port() {
        out.push_str(&format!(":{p}"));
    }
    let path = u.path().trim_end_matches('/');
    out.push_str(path);
    Ok(out)
}

/// The part of a normalised base URL that names it in the credential store: host, port and
/// path without the scheme (`git.example.com`, `example.com/gitea`).
pub fn base_key(base: &str) -> String {
    base.split_once("://").map(|(_, r)| r).unwrap_or(base).to_string()
}

/// Matches a remote against one configured base URL. For http(s) remotes scheme-independent
/// host, port and the base path must match; ssh remotes match by host (their port is the ssh
/// port), with or without the base path. The rest must be exactly `owner/repo`.
pub fn match_base(base: &str, remote: &Remote) -> Option<RepoRef> {
    let b = Url::parse(base).ok()?;
    if b.host_str()?.to_ascii_lowercase() != remote.host {
        return None;
    }
    let prefix = b.path().trim_matches('/');
    let rest = if remote.web_scheme.is_some() {
        // http and https remotes of a host without an explicit port are the same host.
        let same_port = remote.port == b.port_or_known_default()
            || (b.port().is_none() && matches!(remote.port, Some(80) | Some(443)));
        if !same_port {
            return None;
        }
        strip_prefix(&remote.path, prefix)?
    } else {
        strip_prefix(&remote.path, prefix).unwrap_or(&remote.path)
    };
    let mut parts = rest.split('/');
    let (owner, repo) = (parts.next()?, parts.next()?);
    if parts.next().is_some() || owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some(RepoRef {
        owner: owner.to_string(),
        repo: repo.to_string(),
    })
}

fn strip_prefix<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    if prefix.is_empty() {
        return Some(path);
    }
    path.strip_prefix(prefix)?.strip_prefix('/')
}

/// The configured base that matches the remote best (longest base URL wins, so
/// `example.com/gitea` beats `example.com`).
pub fn find_host<'a>(bases: &'a [String], remote_url: &str) -> Option<(&'a str, RepoRef)> {
    let remote = parse_remote(remote_url)?;
    bases
        .iter()
        .filter_map(|b| match_base(b, &remote).map(|r| (b.as_str(), r)))
        .max_by_key(|(b, _)| b.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(owner: &str, repo: &str) -> RepoRef {
        RepoRef {
            owner: owner.into(),
            repo: repo.into(),
        }
    }

    #[test]
    fn parses_https_ssh_and_scp_like_remotes() {
        let r = parse_remote("https://Git.Example.com/acme/web.git").unwrap();
        assert_eq!(r.host, "git.example.com");
        assert_eq!(r.port, Some(443));
        assert_eq!(r.path, "acme/web");
        assert_eq!(r.web_scheme.as_deref(), Some("https"));

        let r = parse_remote("https://user@git.example.com:3000/acme/web/").unwrap();
        assert_eq!((r.port, r.path.as_str()), (Some(3000), "acme/web"));

        let r = parse_remote("ssh://git@git.example.com:2222/acme/web.git").unwrap();
        assert_eq!(
            (r.host.as_str(), r.port, r.path.as_str()),
            ("git.example.com", None, "acme/web")
        );
        assert!(r.web_scheme.is_none());

        let r = parse_remote("git@git.example.com:acme/web.git").unwrap();
        assert_eq!((r.host.as_str(), r.path.as_str()), ("git.example.com", "acme/web"));
        let r = parse_remote("git.example.com:/acme/web").unwrap();
        assert_eq!(r.path, "acme/web");
    }

    #[test]
    fn rejects_local_paths_and_other_schemes() {
        assert!(parse_remote("").is_none());
        assert!(parse_remote("/srv/git/web.git").is_none());
        assert!(parse_remote("../web.git").is_none());
        assert!(parse_remote("C:\\repos\\web").is_none());
        assert!(parse_remote("file:///srv/git/web.git").is_none());
        assert!(parse_remote("./a:b").is_none());
    }

    #[test]
    fn normalises_base_urls() {
        assert_eq!(normalize_base("git.example.com").unwrap(), "https://git.example.com");
        assert_eq!(
            normalize_base(" https://Git.Example.com/ ").unwrap(),
            "https://git.example.com"
        );
        assert_eq!(
            normalize_base("https://example.com:8443/gitea/").unwrap(),
            "https://example.com:8443/gitea"
        );
        assert_eq!(
            normalize_base("http://localhost:3000").unwrap(),
            "http://localhost:3000"
        );
        assert!(normalize_base("http://git.example.com").is_err());
        assert!(normalize_base("ftp://git.example.com").is_err());
        assert!(normalize_base("https://me:secret@git.example.com").is_err());
        assert_eq!(base_key("https://example.com:8443/gitea"), "example.com:8443/gitea");
    }

    #[test]
    fn matches_remotes_to_configured_hosts() {
        let base = "https://git.example.com";
        for url in [
            "https://git.example.com/acme/web.git",
            "http://git.example.com/acme/web",
            "git@git.example.com:acme/web.git",
            "ssh://git@git.example.com:2222/acme/web.git",
        ] {
            assert_eq!(
                match_base(base, &parse_remote(url).unwrap()),
                Some(repo("acme", "web")),
                "{url}"
            );
        }
        for url in [
            "https://other.example.com/acme/web.git",
            "https://git.example.com/acme/web/sub.git",
            "https://git.example.com/web.git",
            "https://git.example.com:3000/acme/web.git",
        ] {
            assert_eq!(match_base(base, &parse_remote(url).unwrap()), None, "{url}");
        }
    }

    #[test]
    fn matches_hosts_with_a_path_and_port() {
        let base = "https://example.com:8443/gitea";
        let m = |u: &str| match_base(base, &parse_remote(u).unwrap());
        assert_eq!(
            m("https://example.com:8443/gitea/acme/web.git"),
            Some(repo("acme", "web"))
        );
        assert_eq!(m("https://example.com:8443/acme/web.git"), None);
        assert_eq!(m("https://example.com/gitea/acme/web.git"), None);
        assert_eq!(m("git@example.com:acme/web.git"), Some(repo("acme", "web")));
        assert_eq!(m("git@example.com:gitea/acme/web.git"), Some(repo("acme", "web")));
    }

    #[test]
    fn prefers_the_most_specific_host() {
        let bases = vec![
            "https://example.com".to_string(),
            "https://example.com/gitea".to_string(),
        ];
        let (b, r) = find_host(&bases, "https://example.com/gitea/acme/web.git").unwrap();
        assert_eq!((b, r), ("https://example.com/gitea", repo("acme", "web")));
        let (b, _) = find_host(&bases, "https://example.com/acme/web.git").unwrap();
        assert_eq!(b, "https://example.com");
        assert!(find_host(&bases, "git@github.example.org:acme/web.git").is_none());
    }
}
