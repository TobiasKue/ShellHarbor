//! `harbor-daemon`: keeps terminal sessions alive independent of the app window.
//!
//! Usage: `harbor-daemon [run]` (foreground), `harbor-daemon status`, `harbor-daemon stop`.

#[cfg(unix)]
mod integration;
mod session;
mod shell;

use harbor_protocol::transport::{self, Endpoint, Listener, ServerStream};
use harbor_protocol::*;
use session::{ClientId, Session, Spawn};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, Notify};

pub type Tx = mpsc::UnboundedSender<Vec<u8>>;

/// Environment adjustments for every spawned shell.
pub struct BaseEnv {
    pub shell: shell::Shell,
    pub set: Vec<(String, String)>,
    pub remove: Vec<String>,
}

impl BaseEnv {
    fn detect() -> BaseEnv {
        let shell = shell::detect();
        let mut set = vec![
            ("TERM".into(), "xterm-256color".into()),
            ("COLORTERM".into(), "truecolor".into()),
            ("TERM_PROGRAM".into(), "ShellHarbor".into()),
            ("TERM_PROGRAM_VERSION".into(), env!("CARGO_PKG_VERSION").into()),
        ];
        set.extend(platform_env(&shell.program));
        // Variables that leak in when the app is started from a dev shell or a Claude session.
        let remove = std::env::vars()
            .map(|(k, _)| k)
            .filter(|k| {
                k.starts_with("npm_")
                    || k.starts_with("TAURI_")
                    || k == "CLAUDECODE"
                    || k.starts_with("CLAUDE_CODE_")
                    || k == "CLAUDE_PID"
                    || k == "TERM_SESSION_ID"
                    || k == "ITERM_SESSION_ID"
                    || k == "TMUX"
            })
            .collect();
        BaseEnv { shell, set, remove }
    }
}

/// Unix: zsh integration (OSC 7) and a `LANG` if none is set.
#[cfg(unix)]
fn platform_env(shell: &str) -> Vec<(String, String)> {
    let user_zdotdir = std::env::var("ZDOTDIR").ok().filter(|z| !z.is_empty());
    let mut set = integration::zsh_env(&state_dir(), shell, user_zdotdir);
    if std::env::var("LANG").map(|l| l.is_empty()).unwrap_or(true) {
        set.push(("LANG".into(), detect_lang()));
    }
    set
}

/// Windows shells take neither the zsh integration nor `LANG`.
#[cfg(windows)]
fn platform_env(_shell: &str) -> Vec<(String, String)> {
    Vec::new()
}

/// macOS: GUI apps get no `LANG`, so derive it from the system locale (AppleLocale).
#[cfg(target_os = "macos")]
fn detect_lang() -> String {
    let out = std::process::Command::new("/usr/bin/defaults")
        .args(["read", "-g", "AppleLocale"])
        .output();
    let locale = out
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    // AppleLocale looks like "de_DE" or "en_DE@rg=dezzzz".
    let base = locale.split('@').next().unwrap_or("").to_string();
    if base.len() >= 5 && base.as_bytes()[2] == b'_' {
        format!("{base}.UTF-8")
    } else {
        "en_US.UTF-8".into()
    }
}

/// Linux: the desktop session normally sets `LANG`; only an empty one gets the C.UTF-8 fallback
/// (part of glibc since 2.35, so it exists without generated locales).
#[cfg(all(unix, not(target_os = "macos")))]
fn detect_lang() -> String {
    "C.UTF-8".into()
}

/// Sender of the last SIGTERM, recorded by a raw handler so the log says who stopped us.
#[cfg(unix)]
static TERM_FROM: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
#[cfg(unix)]
static TERM_SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn on_term(_sig: libc::c_int, info: *mut libc::siginfo_t, _ctx: *mut libc::c_void) {
    let pid = if info.is_null() { 0 } else { sender_pid(info) };
    TERM_FROM.store(pid, Ordering::SeqCst);
    TERM_SEEN.store(true, Ordering::SeqCst);
}

#[cfg(target_os = "macos")]
fn sender_pid(info: *mut libc::siginfo_t) -> i32 {
    unsafe { (*info).si_pid }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn sender_pid(info: *mut libc::siginfo_t) -> i32 {
    unsafe { (*info).si_pid() }
}

#[cfg(unix)]
fn install_term_handler() {
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = on_term as *const () as usize;
        sa.sa_flags = libc::SA_SIGINFO;
        libc::sigemptyset(&mut sa.sa_mask);
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
    }
}

#[cfg(unix)]
fn describe_pid(pid: i32) -> String {
    let name = std::process::Command::new("/bin/ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "?".into());
    format!("pid {pid} ({name})")
}

#[cfg(windows)]
fn describe_pid(pid: i32) -> String {
    let procs = process::snapshot();
    let name = procs
        .iter()
        .find(|p| p.pid == pid as u32)
        .map(|p| p.exe.clone())
        .unwrap_or_else(|| "?".into());
    format!("pid {pid} ({name})")
}

struct Daemon {
    sessions: Mutex<BTreeMap<SessionId, Arc<Session>>>,
    clients: Mutex<HashMap<ClientId, Tx>>,
    next_session: AtomicU64,
    next_client: AtomicU64,
    shutdown: Notify,
    env: BaseEnv,
}

impl Daemon {
    fn broadcast(&self, body: Event) {
        let frame = encode_json(&ServerMsg { req: None, body });
        self.clients
            .lock()
            .unwrap()
            .retain(|_, tx| tx.send(frame.clone()).is_ok());
    }

    fn session(&self, id: SessionId) -> Result<Arc<Session>, String> {
        self.sessions
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("Unknown session {id}"))
    }

    fn handle(self: &Arc<Self>, client: ClientId, tx: &Tx, req: Request) -> Result<Event, String> {
        match req {
            Request::Hello { .. } => Ok(Event::Hello {
                version: PROTOCOL_VERSION,
                pid: std::process::id(),
            }),
            Request::List => {
                let sessions = self.sessions.lock().unwrap().values().cloned().collect::<Vec<_>>();
                Ok(Event::Sessions {
                    sessions: sessions.iter().map(|s| s.snapshot_info()).collect(),
                })
            }
            Request::Create {
                cwd,
                cols,
                rows,
                command,
                env,
                meta,
            } => {
                let id = self.next_session.fetch_add(1, Ordering::Relaxed);
                let weak = Arc::downgrade(self);
                let on_exit = Box::new(move |id, code| {
                    if let Some(d) = weak.upgrade() {
                        d.broadcast(Event::Exited { id, code });
                    }
                });
                let s = Session::spawn(
                    id,
                    Spawn {
                        cwd,
                        cols,
                        rows,
                        command,
                        env,
                        meta,
                    },
                    &self.env,
                    on_exit,
                )?;
                self.sessions.lock().unwrap().insert(id, s.clone());
                let info = s.snapshot_info();
                self.broadcast(Event::Created { session: info.clone() });
                Ok(Event::Session { session: info })
            }
            Request::Attach { id } => {
                self.session(id)?.attach(client, tx);
                Ok(Event::Ok)
            }
            Request::Detach { id } => {
                self.session(id)?.detach(client);
                Ok(Event::Ok)
            }
            Request::Resize { id, cols, rows } => {
                self.session(id)?.resize(cols, rows)?;
                Ok(Event::Ok)
            }
            Request::SetMeta { id, meta } => {
                let s = self.session(id)?;
                s.info.lock().unwrap().meta = meta;
                let info = s.snapshot_info();
                self.broadcast(Event::Updated { session: info.clone() });
                Ok(Event::Session { session: info })
            }
            Request::Kill { id } => {
                let s = self.session(id)?;
                if s.info.lock().unwrap().alive {
                    s.kill();
                }
                self.sessions.lock().unwrap().remove(&id);
                self.broadcast(Event::Removed { id });
                Ok(Event::Ok)
            }
            Request::Shutdown => {
                eprintln!("shutdown requested by client {client}");
                self.shutdown.notify_one();
                Ok(Event::Ok)
            }
        }
    }

    async fn serve_client(self: Arc<Self>, stream: ServerStream) {
        let client = self.next_client.fetch_add(1, Ordering::Relaxed);
        if let Some(pid) = transport::peer_pid(&stream) {
            eprintln!("client {client} connected: {}", describe_pid(pid as i32));
        }
        let (mut rd, mut wr) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        self.clients.lock().unwrap().insert(client, tx.clone());
        let writer = tokio::spawn(async move {
            while let Some(buf) = rx.recv().await {
                if wr.write_all(&buf).await.is_err() {
                    break;
                }
            }
        });

        loop {
            match read_frame(&mut rd).await {
                Ok(Some(Frame::Json(json))) => {
                    let (req, body) = match serde_json::from_slice::<ClientMsg>(&json) {
                        Ok(msg) => (Some(msg.req), self.handle(client, &tx, msg.body)),
                        Err(e) => (None, Err(format!("Invalid message: {e}"))),
                    };
                    let body = body.unwrap_or_else(|message| Event::Error { message });
                    let _ = tx.send(encode_json(&ServerMsg { req, body }));
                }
                Ok(Some(Frame::Data { id, bytes })) => {
                    if let Ok(s) = self.session(id) {
                        s.write(bytes);
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }

        self.clients.lock().unwrap().remove(&client);
        for s in self.sessions.lock().unwrap().values() {
            s.detach(client);
        }
        drop(tx);
        let _ = writer.await;
    }
}

/// Takes an exclusive lock so only one daemon serves a state directory.
#[cfg(unix)]
fn lock_instance(dir: &Path) -> std::io::Result<Option<std::fs::File>> {
    use std::os::unix::io::AsRawFd;
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("daemon.lock"))?;
    let rc = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    Ok(if rc == 0 { Some(f) } else { None })
}

/// Windows: `LockFileEx` through std; the pipe's `first_pipe_instance` is a second guard.
#[cfg(windows)]
fn lock_instance(dir: &Path) -> std::io::Result<Option<std::fs::File>> {
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("daemon.lock"))?;
    match f.try_lock() {
        Ok(()) => Ok(Some(f)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// Folder of the instance lock: next to the socket on Unix (so `HARBOR_SOCKET` alone makes a
/// separate instance, as the tests use it), the state folder on Windows.
fn lock_dir() -> std::path::PathBuf {
    #[cfg(unix)]
    {
        socket_path().parent().unwrap_or(Path::new(".")).to_path_buf()
    }
    #[cfg(windows)]
    {
        state_dir()
    }
}

/// Resolves when the OS asks the daemon to stop: SIGTERM on Unix (SIGHUP is ignored, so the
/// daemon survives the closing of the terminal that started it); Ctrl+C, Ctrl+Break or the
/// closing of its console on Windows, where a daemon started by the app has no console and is
/// stopped through the pipe (`harbor-daemon stop`).
#[cfg(unix)]
async fn stop_signal() -> std::io::Result<()> {
    install_term_handler();
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(200));
    let mut hup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    loop {
        tokio::select! {
            _ = tick.tick() => {
                if TERM_SEEN.load(Ordering::SeqCst) {
                    eprintln!("SIGTERM from {}", describe_pid(TERM_FROM.load(Ordering::SeqCst)));
                    return Ok(());
                }
            }
            _ = hup.recv() => {}
        }
    }
}

#[cfg(windows)]
async fn stop_signal() -> std::io::Result<()> {
    use tokio::signal::windows;
    let mut c = windows::ctrl_c()?;
    let mut brk = windows::ctrl_break()?;
    let mut close = windows::ctrl_close()?;
    let mut shutdown = windows::ctrl_shutdown()?;
    let what = tokio::select! {
        _ = c.recv() => "Ctrl+C",
        _ = brk.recv() => "Ctrl+Break",
        _ = close.recv() => "console closed",
        _ = shutdown.recv() => "system shutdown",
    };
    eprintln!("{what}");
    Ok(())
}

async fn run() -> std::io::Result<()> {
    let ep = Endpoint::from_env();
    let dir = lock_dir();
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let Some(_lock) = lock_instance(&dir)? else {
        eprintln!("harbor-daemon is already running ({ep}).");
        return Ok(());
    };
    let mut listener = Listener::bind(&ep)?;
    eprintln!(
        "harbor-daemon {} pid {} listening on {ep}",
        env!("CARGO_PKG_VERSION"),
        std::process::id(),
    );

    let daemon = Arc::new(Daemon {
        sessions: Mutex::new(BTreeMap::new()),
        clients: Mutex::new(HashMap::new()),
        next_session: AtomicU64::new(1),
        next_client: AtomicU64::new(1),
        shutdown: Notify::new(),
        env: BaseEnv::detect(),
    });

    let stop = stop_signal();
    tokio::pin!(stop);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok(stream) => {
                        tokio::spawn(daemon.clone().serve_client(stream));
                    }
                    // A Windows pipe that cannot be recreated would fail on every turn.
                    Err(e) if cfg!(windows) => {
                        eprintln!("accept: {e}");
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    }
                    Err(_) => {}
                }
            }
            _ = daemon.shutdown.notified() => break,
            res = &mut stop => {
                res?;
                break;
            }
        }
    }
    for s in daemon.sessions.lock().unwrap().values() {
        s.kill();
    }
    listener.close();
    eprintln!("harbor-daemon stopped.");
    Ok(())
}

async fn client_request(req: Request) -> std::io::Result<Event> {
    let mut stream = transport::connect(&Endpoint::from_env()).await?;
    request_on(&mut stream, req).await
}

async fn request_on(stream: &mut transport::ClientStream, req: Request) -> std::io::Result<Event> {
    stream.write_all(&encode_json(&ClientMsg { req: 1, body: req })).await?;
    loop {
        match read_frame(stream).await? {
            Some(Frame::Json(j)) => {
                let msg: ServerMsg = serde_json::from_slice(&j)?;
                if msg.req == Some(1) {
                    return Ok(msg.body);
                }
            }
            Some(_) => {}
            None => return Err(std::io::ErrorKind::UnexpectedEof.into()),
        }
    }
}

/// Asks the daemon to stop and waits (up to 10 s) until it has: its connections close when the
/// process ends. An installer can then replace the binary, which Windows keeps locked while it runs.
async fn stop() -> std::io::Result<()> {
    let mut stream = transport::connect(&Endpoint::from_env()).await?;
    request_on(&mut stream, Request::Shutdown).await?;
    let gone = async { while let Ok(Some(_)) = read_frame(&mut stream).await {} };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), gone).await;
    println!("stopped");
    Ok(())
}

#[tokio::main]
async fn main() {
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "run".into());
    let result = match cmd.as_str() {
        "run" => run().await,
        "stop" => stop().await,
        "status" => client_request(Request::List).await.map(|ev| {
            if let Event::Sessions { sessions } = ev {
                println!("{} session(s)", sessions.len());
                for s in sessions {
                    let state = if s.alive {
                        s.foreground.unwrap_or_else(|| "running".into())
                    } else {
                        format!("exited ({:?})", s.exit_code)
                    };
                    println!("  #{:<4} {:<12} {}", s.id, state, s.cwd);
                }
            }
        }),
        other => {
            eprintln!("Unknown command {other}. Use: run, status, stop");
            std::process::exit(2);
        }
    };
    if let Err(e) = result {
        eprintln!("Error: {e}");
        std::process::exit(1);
    }
}
