//! One PTY with its child process, scrollback and attached clients.

use crate::Tx;
use harbor_protocol::{encode_data, SessionId, SessionInfo};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

pub const SCROLLBACK_BYTES: usize = 4 * 1024 * 1024;
const REPLAY_CHUNK: usize = 64 * 1024;
/// Most terminal sizes remembered per scrollback (a window drag sends many).
const MAX_SIZES: usize = 4096;

/// Private OSC in the replay: `size;<cols>;<rows>` tells the client the terminal size the
/// following output was written for, `replayed` marks the end of the scrollback. Output of
/// full-screen programs (Claude Code, vim …) only lands in the right cells at the size it was
/// drawn for; replayed at another width it turns into a mix of old screens.
pub const REPLAY_OSC: u32 = 7502;

fn size_marker(cols: u16, rows: u16) -> Vec<u8> {
    format!("\x1b]{REPLAY_OSC};size;{cols};{rows}\x07").into_bytes()
}

fn replayed_marker() -> Vec<u8> {
    format!("\x1b]{REPLAY_OSC};replayed\x07").into_bytes()
}

pub type ClientId = u64;

pub struct Session {
    pub id: SessionId,
    pub info: Mutex<SessionInfo>,
    /// `None` once a Windows pseudoconsole was closed after the exit of the shell.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    input: mpsc::Sender<Vec<u8>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    out: Mutex<Output>,
}

#[derive(Default)]
struct Output {
    ring: VecDeque<u8>,
    /// Bytes dropped from the front of `ring` so far.
    dropped: u64,
    truncated: bool,
    /// Terminal size from a byte offset (counted over all output) on, oldest first; the first
    /// entry holds the size at the start of the ring.
    sizes: VecDeque<(u64, u16, u16)>,
    subs: HashMap<ClientId, Tx>,
}

impl Output {
    fn push(&mut self, bytes: &[u8]) {
        self.ring.extend(bytes);
        let excess = self.ring.len().saturating_sub(SCROLLBACK_BYTES);
        if excess > 0 {
            self.ring.drain(..excess);
            self.dropped += excess as u64;
            self.truncated = true;
            // Keep the size in force at the new start of the ring.
            while self.sizes.len() > 1 && self.sizes[1].0 <= self.dropped {
                self.sizes.pop_front();
            }
            if let Some(first) = self.sizes.front_mut() {
                first.0 = first.0.max(self.dropped);
            }
        }
    }

    /// Records that output from now on is written for `cols` x `rows`.
    fn push_size(&mut self, cols: u16, rows: u16) {
        let at = self.dropped + self.ring.len() as u64;
        if let Some(&(last_at, c, r)) = self.sizes.back() {
            if (c, r) == (cols, rows) {
                return;
            }
            if last_at == at {
                self.sizes.pop_back();
            }
        }
        self.sizes.push_back((at, cols, rows));
        if self.sizes.len() > MAX_SIZES {
            self.sizes.pop_front();
        }
    }

    /// The scrollback with size markers where the terminal size changed, starting at a line
    /// boundary if older output was dropped, so the replay does not begin inside an escape
    /// sequence.
    fn snapshot(&self) -> Vec<u8> {
        let (a, b) = self.ring.as_slices();
        let mut all = Vec::with_capacity(a.len() + b.len() + 64);
        all.extend_from_slice(a);
        all.extend_from_slice(b);
        let mut start = 0;
        if self.truncated {
            if let Some(nl) = all.iter().position(|&c| c == b'\n') {
                start = nl + 1;
            }
        }
        let mut out = Vec::with_capacity(all.len() - start + 32 * self.sizes.len());
        let mut pos = start;
        for &(at, cols, rows) in &self.sizes {
            let rel = (at.saturating_sub(self.dropped) as usize).clamp(start, all.len());
            out.extend_from_slice(&all[pos..rel.max(pos)]);
            pos = rel.max(pos);
            out.extend_from_slice(&size_marker(cols, rows));
        }
        out.extend_from_slice(&all[pos..]);
        out
    }
}

pub struct Spawn {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub command: Option<Vec<String>>,
    pub env: Vec<(String, String)>,
    pub meta: serde_json::Value,
}

/// Called from the reader thread once the child has exited.
pub type OnExit = Box<dyn FnOnce(SessionId, Option<i32>) + Send>;

impl Session {
    pub fn spawn(
        id: SessionId,
        req: Spawn,
        base_env: &crate::BaseEnv,
        on_exit: OnExit,
    ) -> Result<Arc<Session>, String> {
        let size = PtySize {
            rows: req.rows.max(1),
            cols: req.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = native_pty_system().openpty(size).map_err(|e| format!("openpty: {e}"))?;

        let mut cmd = match &req.command {
            Some(argv) if !argv.is_empty() => {
                let mut c = CommandBuilder::new(&argv[0]);
                c.args(&argv[1..]);
                c
            }
            _ => {
                let mut c = CommandBuilder::new(&base_env.shell.program);
                c.args(&base_env.shell.args);
                c
            }
        };
        if !std::path::Path::new(&req.cwd).is_dir() {
            return Err(format!("Directory does not exist: {}", req.cwd));
        }
        cmd.cwd(&req.cwd);
        for k in &base_env.remove {
            cmd.env_remove(k);
        }
        for (k, v) in base_env.set.iter().chain(req.env.iter()) {
            cmd.env(k, v);
        }

        let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("spawn: {e}"))?;
        drop(pair.slave);
        let killer = child.clone_killer();
        let pid = child.process_id();
        let mut reader = pair.master.try_clone_reader().map_err(|e| format!("reader: {e}"))?;
        let mut writer = pair.master.take_writer().map_err(|e| format!("writer: {e}"))?;

        let (input, input_rx) = mpsc::channel::<Vec<u8>>();
        std::thread::Builder::new()
            .name(format!("pty-in-{id}"))
            .spawn(move || {
                for chunk in input_rx {
                    if writer.write_all(&chunk).and_then(|_| writer.flush()).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        let info = SessionInfo {
            id,
            cwd: req.cwd,
            pid,
            created_at: now_ms(),
            cols: size.cols,
            rows: size.rows,
            alive: true,
            exit_code: None,
            foreground: None,
            meta: req.meta,
        };
        let session = Arc::new(Session {
            id,
            info: Mutex::new(info),
            master: Mutex::new(Some(pair.master)),
            input,
            killer: Mutex::new(killer),
            out: Mutex::new(Output::default()),
        });
        session.out.lock().unwrap().push_size(size.cols, size.rows);

        // Unix: the reader gets EOF once the child (and whatever it left running) closed the
        // terminal, then reaps the child.
        #[cfg(unix)]
        let mut exit_code = move || child.wait().ok().map(|st| st.exit_code() as i32);
        // Windows: ConPTY keeps the output pipe open until the pseudoconsole is closed, so a
        // waiter closes it (drops the master) when the shell exits; the reader then drains the
        // last output, gets EOF and reports the code.
        #[cfg(windows)]
        let exit_code = {
            let (code_tx, code_rx) = mpsc::channel::<Option<i32>>();
            let s = session.clone();
            std::thread::Builder::new()
                .name(format!("pty-wait-{id}"))
                .spawn(move || {
                    let code = child.wait().ok().map(|st| st.exit_code() as i32);
                    let master = s.master.lock().unwrap().take();
                    drop(master);
                    let _ = code_tx.send(code);
                })
                .map_err(|e| e.to_string())?;
            move || code_rx.recv().ok().flatten()
        };

        let s = session.clone();
        std::thread::Builder::new()
            .name(format!("pty-out-{id}"))
            .spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => s.publish(&buf[..n]),
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                let code = exit_code();
                {
                    let mut info = s.info.lock().unwrap();
                    info.alive = false;
                    info.exit_code = code;
                    info.foreground = None;
                }
                on_exit(s.id, code);
            })
            .map_err(|e| e.to_string())?;

        Ok(session)
    }

    fn publish(&self, bytes: &[u8]) {
        let frame = encode_data(self.id, bytes);
        let mut out = self.out.lock().unwrap();
        out.push(bytes);
        out.subs.retain(|_, tx| tx.send(frame.clone()).is_ok());
    }

    /// Sends the scrollback to `tx`, then subscribes it to live output. Holding the
    /// output lock across both steps guarantees no byte is lost or duplicated.
    pub fn attach(&self, client: ClientId, tx: &Tx) {
        let mut out = self.out.lock().unwrap();
        let mut snap = out.snapshot();
        snap.extend_from_slice(&replayed_marker());
        for chunk in snap.chunks(REPLAY_CHUNK) {
            let _ = tx.send(encode_data(self.id, chunk));
        }
        out.subs.insert(client, tx.clone());
    }

    pub fn detach(&self, client: ClientId) {
        self.out.lock().unwrap().subs.remove(&client);
    }

    pub fn write(&self, bytes: Vec<u8>) {
        let _ = self.input.send(bytes);
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let size = PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        };
        if let Some(master) = self.master.lock().unwrap().as_ref() {
            master.resize(size).map_err(|e| e.to_string())?;
        }
        self.out.lock().unwrap().push_size(size.cols, size.rows);
        let mut info = self.info.lock().unwrap();
        info.cols = size.cols;
        info.rows = size.rows;
        Ok(())
    }

    pub fn kill(&self) {
        let _ = self.killer.lock().unwrap().kill();
    }

    pub fn snapshot_info(&self) -> SessionInfo {
        let mut info = self.info.lock().unwrap().clone();
        if info.alive {
            info.foreground = self.foreground_name();
        }
        info
    }

    #[cfg(unix)]
    fn foreground_name(&self) -> Option<String> {
        let pid = self.master.lock().unwrap().as_ref()?.process_group_leader()?;
        process_name(pid)
    }

    /// Windows has no terminal process group: the deepest descendant of the shell instead.
    #[cfg(windows)]
    fn foreground_name(&self) -> Option<String> {
        use harbor_protocol::process;
        let shell = self.info.lock().unwrap().pid?;
        process::foreground_in(&process::snapshot(), shell)
    }
}

#[cfg(target_os = "macos")]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let mut buf = [0u8; 256];
    let n = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn process_name(pid: libc::pid_t) -> Option<String> {
    std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .ok()
        .map(|s| s.trim().to_string())
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_skips_partial_line_after_truncation() {
        let mut o = Output::default();
        o.push(&vec![b'x'; SCROLLBACK_BYTES - 2]);
        o.push(b"ab\ncd");
        assert!(o.truncated);
        assert_eq!(o.snapshot(), b"cd");
    }

    fn marker(cols: u16, rows: u16) -> String {
        String::from_utf8(size_marker(cols, rows)).unwrap()
    }

    #[test]
    fn snapshot_marks_size_changes_where_they_happened() {
        let mut o = Output::default();
        o.push_size(80, 24);
        o.push(b"a");
        o.push_size(100, 30);
        o.push_size(120, 40); // no output in between: only the last counts
        o.push(b"b");
        o.push_size(120, 40); // unchanged
        let got = String::from_utf8(o.snapshot()).unwrap();
        assert_eq!(got, format!("{}a{}b", marker(80, 24), marker(120, 40)));
    }

    #[test]
    fn size_at_the_start_survives_truncation() {
        let mut o = Output::default();
        o.push_size(80, 24);
        o.push(b"old\n");
        o.push_size(100, 30);
        o.push(&vec![b'x'; SCROLLBACK_BYTES - 1]);
        o.push(b"\nnew");
        assert!(o.truncated);
        let got = String::from_utf8(o.snapshot()).unwrap();
        assert_eq!(got, format!("{}new", marker(100, 30)));
    }
}
