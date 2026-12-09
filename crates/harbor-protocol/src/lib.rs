//! Wire protocol between the ShellHarbor app and `harbor-daemon`.
//!
//! Every frame is `[u32 BE length of the rest][u8 kind][payload]`.
//! * kind 0: a UTF-8 JSON message ([`ClientMsg`] or [`ServerMsg`]).
//! * kind 1: terminal bytes, `[u64 BE session id][bytes]`. Client→daemon it is
//!   input, daemon→client it is output.

pub mod process;
pub mod transport;

use serde::{Deserialize, Serialize};
use std::io;
use std::path::PathBuf;
use tokio::io::{AsyncRead, AsyncReadExt};

pub const PROTOCOL_VERSION: u32 = 1;
pub const KIND_JSON: u8 = 0;
pub const KIND_DATA: u8 = 1;
/// Upper bound for one frame, protects against garbage on the socket.
pub const MAX_FRAME: usize = 16 * 1024 * 1024;

pub type SessionId = u64;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct SessionInfo {
    pub id: SessionId,
    pub cwd: String,
    pub pid: Option<u32>,
    /// Unix time in milliseconds.
    pub created_at: u64,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
    pub exit_code: Option<i32>,
    /// Name of the foreground process of the terminal (e.g. `zsh`, `claude`), if known.
    #[serde(default)]
    pub foreground: Option<String>,
    /// Free-form data owned by the client (project, worktree, title, …).
    #[serde(default)]
    pub meta: serde_json::Value,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Request {
    Hello {
        version: u32,
    },
    List,
    Create {
        cwd: String,
        cols: u16,
        rows: u16,
        /// Program and arguments; `None` starts the user's login shell.
        #[serde(default)]
        command: Option<Vec<String>>,
        #[serde(default)]
        env: Vec<(String, String)>,
        #[serde(default)]
        meta: serde_json::Value,
    },
    /// Replays the scrollback as data frames, then streams live output.
    Attach {
        id: SessionId,
    },
    Detach {
        id: SessionId,
    },
    Resize {
        id: SessionId,
        cols: u16,
        rows: u16,
    },
    SetMeta {
        id: SessionId,
        meta: serde_json::Value,
    },
    /// Kills a running session, or forgets an exited one.
    Kill {
        id: SessionId,
    },
    Shutdown,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Hello {
        version: u32,
        pid: u32,
    },
    Ok,
    Sessions {
        sessions: Vec<SessionInfo>,
    },
    Session {
        session: SessionInfo,
    },
    /// Sent to all clients.
    Created {
        session: SessionInfo,
    },
    /// Sent to all clients.
    Updated {
        session: SessionInfo,
    },
    /// Sent to all clients.
    Exited {
        id: SessionId,
        code: Option<i32>,
    },
    /// Sent to all clients.
    Removed {
        id: SessionId,
    },
    Error {
        message: String,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ClientMsg {
    pub req: u64,
    #[serde(flatten)]
    pub body: Request,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ServerMsg {
    /// Set when the message answers a request; `None` for broadcasts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req: Option<u64>,
    #[serde(flatten)]
    pub body: Event,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Json(Vec<u8>),
    Data { id: SessionId, bytes: Vec<u8> },
}

pub fn encode_json<T: Serialize>(msg: &T) -> Vec<u8> {
    let payload = serde_json::to_vec(msg).expect("protocol messages serialize");
    let mut out = Vec::with_capacity(5 + payload.len());
    out.extend_from_slice(&((payload.len() + 1) as u32).to_be_bytes());
    out.push(KIND_JSON);
    out.extend_from_slice(&payload);
    out
}

pub fn encode_data(id: SessionId, bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(13 + bytes.len());
    out.extend_from_slice(&((bytes.len() + 9) as u32).to_be_bytes());
    out.push(KIND_DATA);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(bytes);
    out
}

/// Reads one frame. `Ok(None)` means the peer closed the connection cleanly.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<Option<Frame>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad frame length {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    match buf[0] {
        KIND_JSON => {
            buf.remove(0);
            Ok(Some(Frame::Json(buf)))
        }
        KIND_DATA if len >= 9 => {
            let id = u64::from_be_bytes(buf[1..9].try_into().unwrap());
            Ok(Some(Frame::Data {
                id,
                bytes: buf.split_off(9),
            }))
        }
        k => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad frame kind {k}"),
        )),
    }
}

/// Directory for socket, lock, log, projects and reviews (overridable with `HARBOR_STATE_DIR`):
/// macOS `~/Library/Application Support/ShellHarbor`, Linux `$XDG_STATE_HOME/shellharbor`
/// (default `~/.local/state/shellharbor`), Windows `%LOCALAPPDATA%\ShellHarbor`.
pub fn state_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("HARBOR_STATE_DIR") {
        return PathBuf::from(dir);
    }
    user_state_dir("ShellHarbor", "shellharbor")
}

/// Per-user state folder of an app: below `~/Library/Application Support` on macOS and below
/// `%LOCALAPPDATA%` on Windows (both named `mac_name`), below the XDG state home elsewhere
/// (named `xdg_name`). Also used for SessionPulse's status folder on macOS and Linux.
pub fn user_state_dir(mac_name: &str, xdg_name: &str) -> PathBuf {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let os = if cfg!(target_os = "macos") {
        Os::Mac
    } else if cfg!(windows) {
        Os::Windows
    } else {
        Os::Other
    };
    let env = DirEnv {
        home: home_dir(),
        xdg_state_home: env("XDG_STATE_HOME"),
        local_app_data: env("LOCALAPPDATA"),
    };
    state_dir_for(os, env, mac_name, xdg_name)
}

/// The user's home folder: `%USERPROFILE%` on Windows, `$HOME` elsewhere.
pub fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).filter(|h| !h.is_empty()).map(PathBuf::from)
}

#[derive(Clone, Copy)]
enum Os {
    Mac,
    Windows,
    Other,
}

struct DirEnv {
    home: Option<PathBuf>,
    xdg_state_home: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
}

fn state_dir_for(os: Os, env: DirEnv, mac_name: &str, xdg_name: &str) -> PathBuf {
    let home = env.home.unwrap_or_else(|| {
        PathBuf::from(match os {
            Os::Windows => r"C:\",
            _ => "/tmp",
        })
    });
    match os {
        Os::Mac => home.join("Library/Application Support").join(mac_name),
        Os::Windows => env
            .local_app_data
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join("AppData").join("Local"))
            .join(mac_name),
        // The XDG spec says to ignore relative paths.
        Os::Other => env
            .xdg_state_home
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join(".local/state"))
            .join(xdg_name),
    }
}

/// Unix socket of the daemon (macOS, Linux); `HARBOR_SOCKET` overrides it.
pub fn socket_path() -> PathBuf {
    if let Some(p) = std::env::var_os("HARBOR_SOCKET") {
        return PathBuf::from(p);
    }
    state_dir().join("daemon.sock")
}

/// Named pipe of the daemon (Windows): `\\.\pipe\shellharbor-<user>`, with a hash of
/// `HARBOR_STATE_DIR` appended when that is set, so a separate state folder means a separate
/// daemon as with the socket. `HARBOR_SOCKET` overrides the whole name.
pub fn pipe_name() -> String {
    if let Some(p) = std::env::var_os("HARBOR_SOCKET") {
        return p.to_string_lossy().into_owned();
    }
    let user = std::env::var("USERNAME").ok();
    let state = std::env::var_os("HARBOR_STATE_DIR");
    pipe_name_for(user.as_deref(), state.as_deref().map(|s| s.as_encoded_bytes()))
}

fn pipe_name_for(user: Option<&str>, state_dir: Option<&[u8]>) -> String {
    let user: String = user
        .filter(|u| !u.is_empty())
        .unwrap_or("user")
        .chars()
        .map(|c| match c {
            'a'..='z' | '0'..='9' | '-' | '_' | '.' => c,
            'A'..='Z' => c.to_ascii_lowercase(),
            _ => '_',
        })
        .collect();
    let mut name = format!(r"\\.\pipe\shellharbor-{user}");
    if let Some(dir) = state_dir {
        // FNV-1a: stable across runs and Rust versions, unlike std's hasher.
        let hash = dir.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| {
            (h ^ b as u64).wrapping_mul(0x0100_0000_01b3)
        });
        name.push_str(&format!("-{hash:016x}"));
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frames_roundtrip() {
        let msg = ClientMsg {
            req: 7,
            body: Request::Resize {
                id: 3,
                cols: 80,
                rows: 24,
            },
        };
        let mut wire = encode_json(&msg);
        wire.extend(encode_data(42, b"hello"));
        let mut r = &wire[..];
        let Some(Frame::Json(j)) = read_frame(&mut r).await.unwrap() else {
            panic!()
        };
        assert_eq!(serde_json::from_slice::<ClientMsg>(&j).unwrap(), msg);
        assert_eq!(
            read_frame(&mut r).await.unwrap(),
            Some(Frame::Data {
                id: 42,
                bytes: b"hello".to_vec()
            })
        );
        assert_eq!(read_frame(&mut r).await.unwrap(), None);
    }

    fn env(home: &str, xdg: Option<&str>, local: Option<&str>) -> DirEnv {
        DirEnv {
            home: Some(PathBuf::from(home)),
            xdg_state_home: xdg.map(PathBuf::from),
            local_app_data: local.map(PathBuf::from),
        }
    }

    #[test]
    fn state_dir_per_platform() {
        let dir = |os, e| state_dir_for(os, e, "ShellHarbor", "shellharbor");
        assert_eq!(
            dir(Os::Mac, env("/h", Some("/x"), None)),
            PathBuf::from("/h/Library/Application Support/ShellHarbor")
        );
        assert_eq!(
            dir(Os::Other, env("/h", None, None)),
            PathBuf::from("/h/.local/state/shellharbor")
        );
        // XDG_STATE_HOME counts only if absolute, and what is absolute depends on the host.
        let xdg = if cfg!(windows) { r"C:\x" } else { "/x" };
        assert_eq!(
            dir(Os::Other, env("/h", Some(xdg), None)),
            PathBuf::from(xdg).join("shellharbor")
        );
        assert_eq!(
            dir(Os::Other, env("/h", Some("rel"), None)),
            PathBuf::from("/h/.local/state/shellharbor")
        );
        // What counts as absolute depends on the host, so use a path that is absolute here.
        let local = if cfg!(windows) {
            r"C:\Users\t\AppData\Local"
        } else {
            "/l"
        };
        assert_eq!(
            dir(Os::Windows, env("/h", Some("/x"), Some(local))),
            PathBuf::from(local).join("ShellHarbor")
        );
        assert_eq!(
            dir(Os::Windows, env("/h", None, Some("rel"))),
            PathBuf::from("/h").join("AppData").join("Local").join("ShellHarbor")
        );
    }

    #[test]
    fn pipe_name_per_user_and_state_dir() {
        assert_eq!(pipe_name_for(Some("Ada"), None), r"\\.\pipe\shellharbor-ada");
        assert_eq!(
            pipe_name_for(Some(r"Ann Lee\x"), None),
            r"\\.\pipe\shellharbor-ann_lee_x"
        );
        assert_eq!(pipe_name_for(None, None), r"\\.\pipe\shellharbor-user");
        let a = pipe_name_for(Some("t"), Some(br"C:\a"));
        let prefix = r"\\.\pipe\shellharbor-t-";
        assert!(a.starts_with(prefix) && a.len() == prefix.len() + 16, "{a}");
        assert_ne!(a, pipe_name_for(Some("t"), Some(br"C:\b")));
        assert_eq!(a, pipe_name_for(Some("t"), Some(br"C:\a")));
    }

    #[test]
    fn broadcast_has_no_req() {
        let s = serde_json::to_string(&ServerMsg {
            req: None,
            body: Event::Removed { id: 1 },
        })
        .unwrap();
        assert_eq!(s, r#"{"type":"removed","id":1}"#);
    }
}
