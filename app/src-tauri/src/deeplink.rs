//! `shellharbor://open?claudeSession=<id>&pid=<pid>`: other apps (e.g. SessionPulse) open the
//! terminal of a Claude Code session. Contract for third-party tools: docs/architecture.md.
//!
//! The link only selects what to show; nothing from it is executed. Parameters are checked
//! strictly (session id charset, numeric pid). Resolution: the terminal whose shell runs the
//! Claude process of `claudeSession` (SessionPulse's status files, as for the sidebar status),
//! else the terminal whose shell is an ancestor of `pid`. The window that shows the terminal (or
//! the primary window) comes to the front and opens it like a notification click; an unknown
//! session brings the app to the front with a short notice (`deep-link-unknown`).
//!
//! Links that arrive before a page has loaded its sessions (cold start) wait until a page calls
//! `deep_link_ready`.

use std::sync::Mutex;

use harbor_protocol::{Event, Request, SessionId, SessionInfo};
use tauri::{AppHandle, Manager, Url};

use crate::claude;
use crate::daemon::DaemonClient;
use crate::notifications::{self, Click, Target};
use crate::windows;

pub const SCHEME: &str = "shellharbor";
const MAX_SESSION_ID: usize = 128;

/// A checked `shellharbor://open` link; at least one field is set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenRequest {
    pub claude_session: Option<String>,
    pub pid: Option<u32>,
}

fn valid_session_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_SESSION_ID && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn parse_pid(s: &str) -> Option<u32> {
    if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>().ok().filter(|p| *p > 1)
}

/// Parses and checks a link. Unknown parameters are ignored (room for later additions); a known
/// one that is repeated or malformed rejects the link.
pub fn parse(url: &Url) -> Result<OpenRequest, String> {
    if url.scheme() != SCHEME {
        return Err(format!("not a {SCHEME}: link"));
    }
    if url.host_str() != Some("open") || !matches!(url.path(), "" | "/") {
        return Err("unknown action (expected shellharbor://open?…)".into());
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err("unexpected user or port".into());
    }
    let mut req = OpenRequest {
        claude_session: None,
        pid: None,
    };
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "claudeSession" => {
                if req.claude_session.is_some() || !valid_session_id(&v) {
                    return Err("invalid claudeSession".into());
                }
                req.claude_session = Some(v.into_owned());
            }
            "pid" => {
                if req.pid.is_some() {
                    return Err("invalid pid".into());
                }
                req.pid = Some(parse_pid(&v).ok_or("invalid pid")?);
            }
            _ => {}
        }
    }
    if req.claude_session.is_none() && req.pid.is_none() {
        return Err("claudeSession or pid required".into());
    }
    Ok(req)
}

/// The terminal (session id) to open: by the Claude process of the session (`claude_pid`, looked
/// up from `claudeSession`), else by `pid`; each is matched to the terminal whose shell is the
/// process itself or one of its ancestors. `terminals` are (session id, shell pid).
pub fn resolve(
    req: &OpenRequest,
    claude_pid: Option<u32>,
    terminals: &[(SessionId, u32)],
    parent: impl Fn(u32) -> Option<u32>,
) -> Option<SessionId> {
    let shells: Vec<u32> = terminals.iter().map(|t| t.1).collect();
    [claude_pid, req.pid]
        .into_iter()
        .flatten()
        .find_map(|p| claude::owning_shell(p, &shells, &parent))
        .and_then(|shell| terminals.iter().find(|t| t.1 == shell).map(|t| t.0))
}

fn terminals(sessions: &[SessionInfo]) -> Vec<(SessionId, u32)> {
    sessions
        .iter()
        .filter(|s| s.alive)
        .filter_map(|s| Some((s.id, s.pid?)))
        .collect()
}

/// Links waiting for a page with loaded sessions.
#[derive(Default)]
pub struct DeepLinks(Mutex<(bool, Vec<OpenRequest>)>);

/// Links from the OS (plugin `on_open_url`, the launch arguments, a second instance).
pub fn receive(app: &AppHandle, urls: Vec<Url>) {
    for url in urls {
        match parse(&url) {
            Ok(req) => {
                let state = app.state::<DeepLinks>();
                let mut s = state.0.lock().unwrap();
                if s.0 {
                    spawn_open(app, req);
                } else {
                    s.1.push(req);
                }
            }
            Err(e) => {
                eprintln!("shellharbor: ignored link: {e}");
                if let Some(label) = windows::primary(app) {
                    windows::bring_to_front(app, &label);
                }
            }
        }
    }
}

fn spawn_open(app: &AppHandle, req: OpenRequest) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { open(&app, req).await });
}

async fn open(app: &AppHandle, req: OpenRequest) {
    let Some(primary) = windows::primary(app) else {
        return;
    };
    let sessions = match app.state::<DaemonClient>().call(&primary, Request::List).await {
        Ok(Event::Sessions { sessions }) => sessions,
        _ => Vec::new(),
    };
    let terms = terminals(&sessions);
    let found = tauri::async_runtime::spawn_blocking(move || {
        let claude_pid = req.claude_session.as_deref().and_then(claude::pid_of_session);
        resolve(&req, claude_pid, &terms, claude::parent_lookup())
    })
    .await
    .ok()
    .flatten();
    match found {
        Some(id) => notifications::open_click(
            app,
            Click {
                window: primary,
                target: Target::Session { id },
            },
        ),
        None => {
            windows::bring_to_front(app, &primary);
            windows::emit_to_window(app, &primary, "deep-link-unknown", ());
        }
    }
}

/// A page has loaded its sessions: open the links that arrived before.
#[tauri::command]
pub fn deep_link_ready(app: AppHandle) {
    let state = app.state::<DeepLinks>();
    let waiting = {
        let mut s = state.0.lock().unwrap();
        s.0 = true;
        std::mem::take(&mut s.1)
    };
    for req in waiting {
        spawn_open(&app, req);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Result<OpenRequest, String> {
        parse(&Url::parse(s).unwrap())
    }

    fn req(session: Option<&str>, pid: Option<u32>) -> OpenRequest {
        OpenRequest {
            claude_session: session.map(String::from),
            pid,
        }
    }

    #[test]
    fn parses_valid_links() {
        let id = "3f2a9c1e-0b7d-4e6a-9f00-123456789abc";
        assert_eq!(
            p(&format!("shellharbor://open?claudeSession={id}&pid=4242")),
            Ok(req(Some(id), Some(4242)))
        );
        assert_eq!(p("shellharbor://open?pid=77"), Ok(req(None, Some(77))));
        assert_eq!(
            p("shellharbor://open/?claudeSession=a_b-C"),
            Ok(req(Some("a_b-C"), None))
        );
        // Unknown parameters are ignored.
        assert_eq!(p("shellharbor://open?pid=77&agent=x"), Ok(req(None, Some(77))));
    }

    #[test]
    fn rejects_bad_links() {
        for bad in [
            "https://open?pid=77",
            "shellharbor://run?pid=77",
            "shellharbor://open/x?pid=77",
            "shellharbor://user@open?pid=77",
            "shellharbor://open:99?pid=77",
            "shellharbor://open",
            "shellharbor://open?agent=x",
            "shellharbor://open?pid=",
            "shellharbor://open?pid=-5",
            "shellharbor://open?pid=+5",
            "shellharbor://open?pid=1",
            "shellharbor://open?pid=0",
            "shellharbor://open?pid=12a",
            "shellharbor://open?pid=99999999999",
            "shellharbor://open?pid=1%3B%20rm",
            "shellharbor://open?pid=7&pid=8",
            "shellharbor://open?claudeSession=",
            "shellharbor://open?claudeSession=a/b",
            "shellharbor://open?claudeSession=..%2F..%2Fx",
            "shellharbor://open?claudeSession=a%20b",
            "shellharbor://open?claudeSession=%24(id)",
            "shellharbor://open?claudeSession=a&claudeSession=b",
        ] {
            assert!(p(bad).is_err(), "{bad} accepted");
        }
        let long = "a".repeat(MAX_SESSION_ID + 1);
        assert!(p(&format!("shellharbor://open?claudeSession={long}")).is_err());
    }

    #[test]
    fn resolves_by_claude_session_then_pid() {
        // 300 (claude) → 200 (npx) → 100 (shell of terminal 1); 600 → 500 (shell of terminal 2).
        let parent = |p| match p {
            300 => Some(200),
            200 => Some(100),
            600 => Some(500),
            100 | 500 => Some(1),
            _ => None,
        };
        let terms = [(1, 100), (2, 500)];
        // The Claude session's process wins over `pid`.
        assert_eq!(resolve(&req(Some("s"), Some(600)), Some(300), &terms, parent), Some(1));
        // Session unknown to SessionPulse: `pid` decides.
        assert_eq!(resolve(&req(Some("s"), Some(600)), None, &terms, parent), Some(2));
        // Session's process outside our terminals: `pid` still decides.
        assert_eq!(resolve(&req(Some("s"), Some(600)), Some(999), &terms, parent), Some(2));
        assert_eq!(resolve(&req(None, Some(100)), None, &terms, parent), Some(1));
        assert_eq!(resolve(&req(None, Some(999)), None, &terms, parent), None);
        assert_eq!(resolve(&req(Some("s"), None), None, &terms, parent), None);
    }
}
