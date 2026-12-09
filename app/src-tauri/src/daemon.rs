//! Connections from the app to `harbor-daemon`, one per app window (the daemon serves several
//! clients); starts the daemon when none is running. Events of a connection go only to its window.

use harbor_protocol::transport::{self, Endpoint};
use harbor_protocol::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};

pub type OutputChannel = Channel<InvokeResponseBody>;

pub struct DaemonClient {
    app: AppHandle,
    conns: tokio::sync::Mutex<HashMap<String, Arc<Conn>>>,
}

struct Conn {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Event>>>,
    outputs: Mutex<HashMap<SessionId, OutputChannel>>,
    next_req: AtomicU64,
    closed: AtomicBool,
    /// Reader and writer task; aborting both closes the socket.
    tasks: Mutex<Vec<tokio::task::AbortHandle>>,
}

impl Conn {
    async fn call(&self, body: Request) -> Result<Event, String> {
        let req = self.next_req.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(req, tx);
        self.tx
            .send(encode_json(&ClientMsg { req, body }))
            .map_err(|_| "Lost connection to the daemon".to_string())?;
        match tokio::time::timeout(Duration::from_secs(15), rx).await {
            Ok(Ok(Event::Error { message })) => Err(message),
            Ok(Ok(ev)) => Ok(ev),
            Ok(Err(_)) => Err("Lost connection to the daemon".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&req);
                Err("Daemon is not responding".into())
            }
        }
    }
}

impl DaemonClient {
    pub fn new(app: AppHandle) -> Self {
        DaemonClient {
            app,
            conns: tokio::sync::Mutex::new(HashMap::new()),
        }
    }

    async fn conn(&self, window: &str) -> Result<Arc<Conn>, String> {
        let mut guard = self.conns.lock().await;
        if let Some(c) = guard.get(window) {
            if !c.closed.load(Ordering::Relaxed) {
                return Ok(c.clone());
            }
        }
        let c = self.connect(window).await?;
        guard.insert(window.to_string(), c.clone());
        Ok(c)
    }

    /// Drops the connection of a closed window; the daemon detaches its terminals.
    pub async fn close(&self, window: &str) {
        if let Some(c) = self.conns.lock().await.remove(window) {
            c.closed.store(true, Ordering::Relaxed);
            c.tasks.lock().unwrap().iter().for_each(|t| t.abort());
            c.pending.lock().unwrap().clear();
            c.outputs.lock().unwrap().clear();
        }
    }

    async fn connect(&self, window: &str) -> Result<Arc<Conn>, String> {
        let ep = Endpoint::from_env();
        let stream = match transport::connect(&ep).await {
            Ok(s) => s,
            Err(_) => {
                spawn_daemon()?;
                let mut last = None;
                let mut found = None;
                for _ in 0..100 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    match transport::connect(&ep).await {
                        Ok(s) => {
                            found = Some(s);
                            break;
                        }
                        Err(e) => last = Some(e),
                    }
                }
                found.ok_or_else(|| {
                    format!(
                        "Daemon does not start: {}",
                        last.map(|e| e.to_string()).unwrap_or_default()
                    )
                })?
            }
        };

        let (mut rd, mut wr) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let conn = Arc::new(Conn {
            tx,
            pending: Mutex::new(HashMap::new()),
            outputs: Mutex::new(HashMap::new()),
            next_req: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            tasks: Mutex::new(Vec::new()),
        });

        let writer = tokio::spawn(async move {
            while let Some(buf) = rx.recv().await {
                if wr.write_all(&buf).await.is_err() {
                    break;
                }
            }
        });

        let c = conn.clone();
        let app = self.app.clone();
        let label = window.to_string();
        let reader = tokio::spawn(async move {
            loop {
                match read_frame(&mut rd).await {
                    Ok(Some(Frame::Json(json))) => {
                        let Ok(msg) = serde_json::from_slice::<ServerMsg>(&json) else {
                            continue;
                        };
                        match msg.req {
                            Some(req) => {
                                if let Some(tx) = c.pending.lock().unwrap().remove(&req) {
                                    let _ = tx.send(msg.body);
                                }
                            }
                            None => {
                                crate::windows::emit_to_window(&app, &label, "daemon-event", &msg.body);
                            }
                        }
                    }
                    Ok(Some(Frame::Data { id, bytes })) => {
                        let ch = c.outputs.lock().unwrap().get(&id).cloned();
                        if let Some(ch) = ch {
                            if ch.send(InvokeResponseBody::Raw(bytes)).is_err() {
                                c.outputs.lock().unwrap().remove(&id);
                            }
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
            c.closed.store(true, Ordering::Relaxed);
            c.pending.lock().unwrap().clear();
            c.outputs.lock().unwrap().clear();
            crate::windows::emit_to_window(&app, &label, "daemon-disconnected", ());
        });
        *conn.tasks.lock().unwrap() = vec![writer.abort_handle(), reader.abort_handle()];

        match conn
            .call(Request::Hello {
                version: PROTOCOL_VERSION,
            })
            .await?
        {
            Event::Hello { version, .. } if version == PROTOCOL_VERSION => Ok(conn),
            Event::Hello { version, .. } => Err(format!(
                "Daemon speaks protocol {version}, the app {PROTOCOL_VERSION}. Stop the daemon with `harbor-daemon stop`."
            )),
            other => Err(format!("Unexpected response: {other:?}")),
        }
    }

    pub async fn call(&self, window: &str, req: Request) -> Result<Event, String> {
        self.conn(window).await?.call(req).await
    }

    pub async fn attach(&self, window: &str, id: SessionId, channel: OutputChannel) -> Result<(), String> {
        let c = self.conn(window).await?;
        // Register first: the daemon sends the scrollback before its answer.
        c.outputs.lock().unwrap().insert(id, channel);
        match c.call(Request::Attach { id }).await {
            Ok(_) => Ok(()),
            Err(e) => {
                c.outputs.lock().unwrap().remove(&id);
                Err(e)
            }
        }
    }

    pub async fn detach(&self, window: &str, id: SessionId) -> Result<(), String> {
        let c = self.conn(window).await?;
        c.outputs.lock().unwrap().remove(&id);
        c.call(Request::Detach { id }).await.map(|_| ())
    }

    pub async fn write(&self, window: &str, id: SessionId, bytes: &[u8]) -> Result<(), String> {
        let c = self.conn(window).await?;
        c.tx.send(encode_data(id, bytes))
            .map_err(|_| "Lost connection to the daemon".into())
    }
}

/// Starts `harbor-daemon run` next to our own executable, in its own session so it
/// outlives the app.
fn spawn_daemon() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bin = exe.with_file_name(format!("harbor-daemon{}", std::env::consts::EXE_SUFFIX));
    if !bin.exists() {
        return Err(format!("harbor-daemon not found: {}", bin.display()));
    }
    let dir = state_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // An AppImage runs from a FUSE mount that disappears when the app quits, so the daemon,
    // which outlives the app, runs from a copy in the state folder.
    #[cfg(unix)]
    let bin = if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some() {
        stable_copy(&bin, &dir.join("bin")).map_err(|e| format!("Daemon copy: {e}"))?
    } else {
        bin
    };
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("daemon.log"))
        .map_err(|e| e.to_string())?;
    let home = home_dir().unwrap_or_else(|| std::path::PathBuf::from(if cfg!(windows) { r"C:\" } else { "/" }));
    spawn_detached(&bin, &["run"], &home, log)
}

/// Copies `bin` into `dir` unless an identical copy is there. Replaces by rename, so a daemon
/// still running from the old copy is not disturbed.
#[cfg(unix)]
fn stable_copy(bin: &std::path::Path, dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let name = bin.file_name().ok_or_else(|| std::io::Error::other("no file name"))?;
    let target = dir.join(name);
    let bytes = std::fs::read(bin)?;
    if std::fs::read(&target).is_ok_and(|old| old == bytes) {
        return Ok(target);
    }
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{}.{}", name.to_string_lossy(), std::process::id()));
    std::fs::write(&tmp, &bytes)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&tmp, &target)?;
    Ok(target)
}

/// macOS: `posix_spawn` with a new session and disclaimed responsibility, so the daemon is
/// its own "responsible process" and is not terminated together with the app (Dock quit
/// sent it SIGTERM). Falls back to the plain spawn if the private symbol is missing.
#[cfg(target_os = "macos")]
fn spawn_detached(
    bin: &std::path::Path,
    args: &[&str],
    cwd: &std::path::Path,
    log: std::fs::File,
) -> Result<(), String> {
    match mac_spawn::spawn_disclaimed(bin, args, cwd, &log) {
        Ok(Some(pid)) => {
            std::thread::spawn(move || unsafe {
                let mut status = 0;
                libc::waitpid(pid, &mut status, 0);
            });
            Ok(())
        }
        Ok(None) => spawn_setsid(bin, args, cwd, log),
        Err(e) => Err(format!("Daemon start: {e}")),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_detached(
    bin: &std::path::Path,
    args: &[&str],
    cwd: &std::path::Path,
    log: std::fs::File,
) -> Result<(), String> {
    spawn_setsid(bin, args, cwd, log)
}

/// Windows: no console window, detached from the app's console and its Ctrl+C group, and out
/// of the app's job object where the job allows that (a terminal or IDE that started the app
/// may kill its whole job on exit). A job without breakaway rights refuses the flag with
/// "access denied"; then the daemon starts inside the job.
#[cfg(windows)]
fn spawn_detached(
    bin: &std::path::Path,
    args: &[&str],
    cwd: &std::path::Path,
    log: std::fs::File,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const ERROR_ACCESS_DENIED: i32 = 5;
    let spawn = |flags: u32| -> std::io::Result<std::process::Child> {
        std::process::Command::new(bin)
            .args(args)
            .current_dir(cwd)
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log.try_clone()?)
            .creation_flags(flags)
            .spawn()
    };
    let child = match spawn(win_flags::DETACHED | win_flags::CREATE_BREAKAWAY_FROM_JOB) {
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED) => spawn(win_flags::DETACHED),
        other => other,
    };
    // Dropping the handle neither waits for nor ends the daemon.
    child.map(drop).map_err(|e| format!("Daemon start: {e}"))
}

/// Process creation flags (`winbase.h`), kept here so the app needs no Windows bindings crate.
#[cfg(any(windows, test))]
mod win_flags {
    pub const DETACHED_PROCESS: u32 = 0x0000_0008;
    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    pub const DETACHED: u32 = CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
}

#[cfg(test)]
mod win_flag_tests {
    use super::win_flags::*;

    #[test]
    fn detached_flags_match_winbase() {
        assert_eq!(DETACHED, 0x0800_0208);
        assert_eq!(DETACHED & CREATE_BREAKAWAY_FROM_JOB, 0);
    }
}

/// Plain spawn: stdin null, output to the log, new session via `setsid` in the child.
#[cfg(unix)]
fn spawn_setsid(bin: &std::path::Path, args: &[&str], cwd: &std::path::Path, log: std::fs::File) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("Daemon start: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(target_os = "macos")]
mod mac_spawn {
    use std::ffi::{CStr, CString, OsStr};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    /// `<sys/spawn.h>`; not exported by the libc crate.
    pub const POSIX_SPAWN_SETSID: libc::c_short = 0x0400;

    pub fn spawn_flags() -> libc::c_short {
        POSIX_SPAWN_SETSID | libc::POSIX_SPAWN_CLOEXEC_DEFAULT as libc::c_short
    }

    type SetDisclaim = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;

    /// `responsibility_spawnattrs_setdisclaim` (private, in libSystem since macOS 10.14),
    /// looked up at runtime so a missing symbol means fallback instead of a link error.
    fn setdisclaim() -> Option<SetDisclaim> {
        let name = c"responsibility_spawnattrs_setdisclaim";
        let sym = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
        (!sym.is_null()).then(|| unsafe { std::mem::transmute::<*mut libc::c_void, SetDisclaim>(sym) })
    }

    fn cstr(s: &OsStr) -> Result<CString, String> {
        CString::new(s.as_bytes()).map_err(|e| e.to_string())
    }

    /// argv: the program path first, then the arguments.
    pub fn build_argv(bin: &Path, args: &[&str]) -> Result<Vec<CString>, String> {
        std::iter::once(bin.as_os_str())
            .chain(args.iter().map(OsStr::new))
            .map(cstr)
            .collect()
    }

    /// envp as `KEY=VALUE` from the current environment.
    pub fn build_envp() -> Vec<CString> {
        std::env::vars_os()
            .filter_map(|(k, v)| {
                let mut kv = k.as_bytes().to_vec();
                kv.push(b'=');
                kv.extend_from_slice(v.as_bytes());
                CString::new(kv).ok()
            })
            .collect()
    }

    fn ptrs(v: &[CString]) -> Vec<*mut libc::c_char> {
        v.iter()
            .map(|c| c.as_ptr() as *mut libc::c_char)
            .chain(std::iter::once(std::ptr::null_mut()))
            .collect()
    }

    fn check(rc: libc::c_int, what: &str) -> Result<(), String> {
        if rc == 0 {
            Ok(())
        } else {
            Err(format!("{what}: {}", std::io::Error::from_raw_os_error(rc)))
        }
    }

    /// Spawns `bin args…` with stdin `/dev/null`, stdout/stderr to `log`, cwd `cwd`, a new
    /// session, no other inherited descriptors and disclaimed responsibility.
    /// `Ok(None)`: disclaim is not available, the caller should use the plain spawn.
    pub fn spawn_disclaimed(
        bin: &Path,
        args: &[&str],
        cwd: &Path,
        log: &std::fs::File,
    ) -> Result<Option<libc::pid_t>, String> {
        let Some(disclaim) = setdisclaim() else {
            return Ok(None);
        };
        let argv = build_argv(bin, args)?;
        let envp = build_envp();
        let (argv_p, envp_p) = (ptrs(&argv), ptrs(&envp));
        let cwd_c = cstr(cwd.as_os_str())?;
        let devnull: &CStr = c"/dev/null";
        let fd = log.as_raw_fd();
        unsafe {
            let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
            let mut fa: libc::posix_spawn_file_actions_t = std::mem::zeroed();
            check(libc::posix_spawnattr_init(&mut attr), "spawnattr_init")?;
            if let Err(e) = check(libc::posix_spawn_file_actions_init(&mut fa), "file_actions_init") {
                libc::posix_spawnattr_destroy(&mut attr);
                return Err(e);
            }
            let res = (|| {
                check(libc::posix_spawnattr_setflags(&mut attr, spawn_flags()), "setflags")?;
                check(disclaim(&mut attr, 1), "setdisclaim")?;
                check(
                    libc::posix_spawn_file_actions_addopen(&mut fa, 0, devnull.as_ptr(), libc::O_RDONLY, 0),
                    "addopen",
                )?;
                check(libc::posix_spawn_file_actions_adddup2(&mut fa, fd, 1), "adddup2")?;
                check(libc::posix_spawn_file_actions_adddup2(&mut fa, fd, 2), "adddup2")?;
                check(
                    libc::posix_spawn_file_actions_addchdir_np(&mut fa, cwd_c.as_ptr()),
                    "addchdir",
                )?;
                let mut pid: libc::pid_t = 0;
                check(
                    libc::posix_spawn(&mut pid, argv[0].as_ptr(), &fa, &attr, argv_p.as_ptr(), envp_p.as_ptr()),
                    "posix_spawn",
                )?;
                Ok(Some(pid))
            })();
            libc::posix_spawn_file_actions_destroy(&mut fa);
            libc::posix_spawnattr_destroy(&mut attr);
            res
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::mac_spawn::*;
    use std::io::Read;
    use std::path::Path;

    extern "C" {
        fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
    }

    #[test]
    fn argv_and_flags() {
        let argv = build_argv(Path::new("/x/harbor-daemon"), &["run"]).unwrap();
        let argv: Vec<_> = argv.iter().map(|c| c.to_str().unwrap()).collect();
        assert_eq!(argv, ["/x/harbor-daemon", "run"]);
        let f = spawn_flags();
        assert_ne!(f & POSIX_SPAWN_SETSID, 0);
        assert_ne!(f & libc::POSIX_SPAWN_CLOEXEC_DEFAULT as libc::c_short, 0);
        assert!(build_envp().iter().all(|c| c.as_bytes().contains(&b'=')));
    }

    /// The child runs in its own session, is responsible for itself, starts in `cwd` and
    /// writes stdout/stderr to the log.
    #[test]
    fn spawn_disclaimed_detaches() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("daemon.log");
        let log = std::fs::File::create(&log_path).unwrap();
        let cwd = std::fs::canonicalize(dir.path()).unwrap();
        let pid = spawn_disclaimed(
            Path::new("/bin/sh"),
            &["-c", "pwd; echo err >&2; read x || echo eof; sleep 2"],
            &cwd,
            &log,
        )
        .unwrap()
        .expect("disclaim symbol present on macOS");
        // Wait for the child's output instead of a fixed pause; it sleeps 2 s after writing it.
        let expected = format!("{}\nerr\neof\n", cwd.display());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut out = String::new();
        while std::time::Instant::now() < deadline {
            out.clear();
            std::fs::File::open(&log_path)
                .unwrap()
                .read_to_string(&mut out)
                .unwrap();
            if out == expected {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let (sid, resp) = unsafe { (libc::getsid(pid), responsibility_get_pid_responsible_for_pid(pid)) };
        unsafe { libc::kill(pid, libc::SIGKILL) };
        let mut status = 0;
        unsafe { libc::waitpid(pid, &mut status, 0) };
        assert_eq!(sid, pid, "new session");
        assert_eq!(resp, pid, "responsible for itself");
        assert_eq!(out, expected);
    }
}

#[cfg(all(test, unix))]
mod copy_tests {
    use super::stable_copy;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn stable_copy_writes_once_and_replaces_changed_binaries() {
        let src_dir = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        let bin = src_dir.path().join("harbor-daemon");
        std::fs::write(&bin, b"v1").unwrap();
        let copy = stable_copy(&bin, dst.path()).unwrap();
        assert_eq!(copy, dst.path().join("harbor-daemon"));
        assert_eq!(std::fs::read(&copy).unwrap(), b"v1");
        assert_eq!(std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777, 0o755);
        std::fs::write(&bin, b"v2").unwrap();
        stable_copy(&bin, dst.path()).unwrap();
        assert_eq!(std::fs::read(&copy).unwrap(), b"v2");
        assert_eq!(std::fs::read_dir(dst.path()).unwrap().count(), 1);
    }
}
