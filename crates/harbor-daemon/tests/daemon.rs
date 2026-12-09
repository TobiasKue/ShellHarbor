//! Starts the real daemon binary on a temporary socket (Windows: named pipe) and talks to it.

use harbor_protocol::transport::{connect, ClientStream, Endpoint};
use harbor_protocol::*;
use std::process::{Child, Command};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::time::timeout;

/// Shells under ConPTY start slower than a Unix `cat`.
const FRAME_TIMEOUT: Duration = Duration::from_secs(if cfg!(windows) { 20 } else { 5 });

struct DaemonProc {
    child: Child,
    dir: tempfile::TempDir,
    ep: Endpoint,
}

impl Drop for DaemonProc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(unix)]
fn temp_endpoint() -> (tempfile::TempDir, Endpoint) {
    // Short path: Unix socket paths are limited to ~104 bytes on macOS.
    let dir = tempfile::Builder::new().prefix("hb").tempdir_in("/tmp").unwrap();
    let sock = dir.path().join("d.sock");
    (dir, Endpoint(sock))
}

#[cfg(windows)]
fn temp_endpoint() -> (tempfile::TempDir, Endpoint) {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let dir = tempfile::tempdir().unwrap();
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let pipe = format!(r"\\.\pipe\harbor-test-{}-{n}", std::process::id());
    (dir, Endpoint(pipe))
}

async fn start() -> DaemonProc {
    let (dir, ep) = temp_endpoint();
    let child = Command::new(env!("CARGO_BIN_EXE_harbor-daemon"))
        .arg("run")
        .env("HARBOR_SOCKET", ep.to_string())
        // Windows keeps the instance lock in the state folder.
        .env("HARBOR_STATE_DIR", dir.path())
        .spawn()
        .unwrap();
    // Owned right away, so the daemon is killed even if the test fails below.
    let d = DaemonProc { child, dir, ep };
    for _ in 0..100 {
        if connect(&d.ep).await.is_ok() {
            return d;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("daemon did not start");
}

struct Conn {
    s: ClientStream,
    req: u64,
    /// Output collected per session, and broadcasts seen while waiting.
    out: std::collections::HashMap<SessionId, Vec<u8>>,
    events: Vec<Event>,
}

impl Conn {
    async fn new(d: &DaemonProc) -> Conn {
        Conn {
            s: connect(&d.ep).await.unwrap(),
            req: 0,
            out: Default::default(),
            events: vec![],
        }
    }

    /// Reads one frame: output is collected, JSON messages are returned.
    async fn pump(&mut self) -> Option<ServerMsg> {
        match timeout(FRAME_TIMEOUT, read_frame(&mut self.s))
            .await
            .expect("timeout")
            .unwrap()
        {
            Some(Frame::Json(j)) => Some(serde_json::from_slice(&j).unwrap()),
            Some(Frame::Data { id, bytes }) => {
                // ConPTY (started with PSEUDOCONSOLE_INHERIT_CURSOR) asks for the cursor position
                // and holds all output until a terminal answers; xterm.js does that in the app.
                if bytes.windows(4).any(|w| w == b"\x1b[6n") {
                    self.s.write_all(&encode_data(id, b"\x1b[1;1R")).await.unwrap();
                }
                self.out.entry(id).or_default().extend(bytes);
                None
            }
            None => panic!("connection closed"),
        }
    }

    async fn call(&mut self, body: Request) -> Event {
        self.req += 1;
        let req = self.req;
        self.s.write_all(&encode_json(&ClientMsg { req, body })).await.unwrap();
        loop {
            match self.pump().await {
                Some(msg) if msg.req == Some(req) => return msg.body,
                Some(msg) => self.events.push(msg.body),
                None => {}
            }
        }
    }

    async fn wait_output(&mut self, id: SessionId, needle: &str) {
        while !String::from_utf8_lossy(self.out.get(&id).map(|v| &v[..]).unwrap_or(&[])).contains(needle) {
            if let Some(m) = self.pump().await {
                self.events.push(m.body);
            }
        }
    }

    async fn wait_event(&mut self, pred: impl Fn(&Event) -> bool) {
        while !self.events.iter().any(&pred) {
            if let Some(m) = self.pump().await {
                self.events.push(m.body);
            }
        }
    }
}

/// Platform pieces of the tests: a folder that exists, a program that echoes its input, a
/// script that reads a line, prints `got <line>` and exits with 3, and the Enter key.
#[cfg(unix)]
mod sys {
    pub fn cwd() -> String {
        "/tmp".into()
    }
    pub const MISSING_DIR: &str = "/does/not/exist";
    pub const ECHO: &[&str] = &["/bin/cat"];
    pub const READ_EXIT_3: &[&str] = &["/bin/sh", "-c", "read x; echo got $x; exit 3"];
    pub const ENTER: &str = "\n";
}

#[cfg(windows)]
mod sys {
    pub fn cwd() -> String {
        std::env::temp_dir().to_string_lossy().into_owned()
    }
    pub const MISSING_DIR: &str = r"C:\does\not\exist";
    /// Interactive cmd echoes what is typed.
    pub const ECHO: &[&str] = &["cmd.exe"];
    pub const READ_EXIT_3: &[&str] = &[
        "powershell.exe",
        "-NoProfile",
        "-Command",
        "$x = Read-Host; Write-Output ('got ' + $x); exit 3",
    ];
    pub const ENTER: &str = "\r";
}

fn create(cmd: &[&str]) -> Request {
    Request::Create {
        cwd: sys::cwd(),
        cols: 80,
        rows: 24,
        command: Some(cmd.iter().map(|s| s.to_string()).collect()),
        env: vec![],
        meta: serde_json::json!({"title": "t"}),
    }
}

fn line(s: &str) -> Vec<u8> {
    format!("{s}{}", sys::ENTER).into_bytes()
}

#[tokio::test]
async fn output_input_exit_and_replay() {
    let d = start().await;
    let mut c = Conn::new(&d).await;
    assert!(matches!(
        c.call(Request::Hello {
            version: PROTOCOL_VERSION
        })
        .await,
        Event::Hello { .. }
    ));

    let Event::Session { session } = c.call(create(sys::ECHO)).await else {
        panic!()
    };
    let id = session.id;
    assert_eq!(c.call(Request::Attach { id }).await, Event::Ok);
    c.s.write_all(&encode_data(id, &line("ping"))).await.unwrap();
    c.wait_output(id, "ping").await;

    // A second client sees the same scrollback on attach, then live output.
    let mut c2 = Conn::new(&d).await;
    assert_eq!(c2.call(Request::Attach { id }).await, Event::Ok);
    assert!(String::from_utf8_lossy(&c2.out[&id]).contains("ping"));
    c.s.write_all(&encode_data(id, &line("pong"))).await.unwrap();
    c2.wait_output(id, "pong").await;

    // Kill removes it for everyone.
    assert_eq!(c.call(Request::Kill { id }).await, Event::Ok);
    c2.wait_event(|e| *e == Event::Removed { id }).await;
    let Event::Sessions { sessions } = c.call(Request::List).await else {
        panic!()
    };
    assert!(sessions.is_empty());
}

#[tokio::test]
async fn exit_is_reported_and_session_survives_client_disconnect() {
    let d = start().await;
    let id = {
        let mut c = Conn::new(&d).await;
        let Event::Session { session } = c.call(create(sys::READ_EXIT_3)).await else {
            panic!()
        };
        session.id
    }; // client gone, session keeps running

    let mut c = Conn::new(&d).await;
    let Event::Sessions { sessions } = c.call(Request::List).await else {
        panic!()
    };
    assert!(sessions.iter().any(|s| s.id == id && s.alive && s.meta["title"] == "t"));
    c.call(Request::Attach { id }).await;
    c.s.write_all(&encode_data(id, &line("abc"))).await.unwrap();
    c.wait_output(id, "got abc").await;
    c.wait_event(|e| *e == Event::Exited { id, code: Some(3) }).await;

    let Event::Sessions { sessions } = c.call(Request::List).await else {
        panic!()
    };
    assert!(sessions
        .iter()
        .any(|s| s.id == id && !s.alive && s.exit_code == Some(3)));
}

#[tokio::test]
async fn errors_are_answered() {
    let d = start().await;
    let mut c = Conn::new(&d).await;
    assert!(matches!(c.call(Request::Attach { id: 999 }).await, Event::Error { .. }));
    let mut bad = create(sys::ECHO);
    if let Request::Create { cwd, .. } = &mut bad {
        *cwd = sys::MISSING_DIR.into();
    }
    assert!(matches!(c.call(bad).await, Event::Error { .. }));
}

/// `harbor-daemon stop` ends the daemon through the socket or pipe on every platform.
#[tokio::test]
async fn stop_command_ends_the_daemon() {
    let mut d = start().await;
    let out = Command::new(env!("CARGO_BIN_EXE_harbor-daemon"))
        .arg("stop")
        .env("HARBOR_SOCKET", d.ep.to_string())
        .env("HARBOR_STATE_DIR", d.dir.path())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    for _ in 0..100 {
        if let Some(status) = d.child.try_wait().unwrap() {
            assert!(status.success());
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("daemon still running after stop");
}
