//! Local connection between app and daemon: a Unix socket on macOS and Linux
//! ([`crate::socket_path`], mode 0600), a named pipe on Windows ([`crate::pipe_name`]) that only
//! the current user (and SYSTEM) may open and that rejects remote clients.
//!
//! Both sides use [`Endpoint`], [`connect`] and [`Listener`]; the streams are plain
//! `AsyncRead + AsyncWrite`, so the framing in the crate root works on either.

#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
pub use windows::*;

#[cfg(unix)]
mod unix {
    use std::io;
    use std::path::PathBuf;
    use tokio::net::{UnixListener, UnixStream};

    pub type ClientStream = UnixStream;
    pub type ServerStream = UnixStream;

    /// Where the daemon listens.
    #[derive(Clone, Debug, PartialEq)]
    pub struct Endpoint(pub PathBuf);

    impl Endpoint {
        pub fn from_env() -> Endpoint {
            Endpoint(crate::socket_path())
        }
    }

    impl std::fmt::Display for Endpoint {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            self.0.display().fmt(f)
        }
    }

    pub async fn connect(ep: &Endpoint) -> io::Result<ClientStream> {
        UnixStream::connect(&ep.0).await
    }

    pub struct Listener {
        inner: UnixListener,
        path: PathBuf,
    }

    impl Listener {
        /// Replaces a stale socket file; the caller holds the instance lock.
        pub fn bind(ep: &Endpoint) -> io::Result<Listener> {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::remove_file(&ep.0);
            let inner = UnixListener::bind(&ep.0)?;
            std::fs::set_permissions(&ep.0, std::fs::Permissions::from_mode(0o600))?;
            Ok(Listener {
                inner,
                path: ep.0.clone(),
            })
        }

        /// Cancel safe, so it can be used in `tokio::select!`.
        pub async fn accept(&mut self) -> io::Result<ServerStream> {
            self.inner.accept().await.map(|(s, _)| s)
        }

        /// Removes the socket file.
        pub fn close(self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// Process id of the connected client, if the OS tells.
    pub fn peer_pid(s: &ServerStream) -> Option<u32> {
        s.peer_cred().ok()?.pid().map(|p| p as u32)
    }
}

#[cfg(windows)]
mod windows {
    use std::io;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, HANDLE};

    pub type ClientStream = NamedPipeClient;
    pub type ServerStream = NamedPipeServer;

    /// Where the daemon listens.
    #[derive(Clone, Debug, PartialEq)]
    pub struct Endpoint(pub String);

    impl Endpoint {
        pub fn from_env() -> Endpoint {
            Endpoint(crate::pipe_name())
        }
    }

    impl std::fmt::Display for Endpoint {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            self.0.fmt(f)
        }
    }

    pub async fn connect(ep: &Endpoint) -> io::Result<ClientStream> {
        // All instances busy means the daemon is between two accepts: retry briefly.
        for _ in 0..50 {
            match ClientOptions::new().open(&ep.0) {
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                other => return other,
            }
        }
        ClientOptions::new().open(&ep.0)
    }

    pub struct Listener {
        name: String,
        next: NamedPipeServer,
    }

    impl Listener {
        /// Fails if another process already serves this pipe (`first_pipe_instance`), so a
        /// second daemon cannot steal clients.
        pub fn bind(ep: &Endpoint) -> io::Result<Listener> {
            let next = create(&ep.0, true)?;
            Ok(Listener {
                name: ep.0.clone(),
                next,
            })
        }

        /// Cancel safe (`NamedPipeServer::connect` is), so it can be used in `tokio::select!`.
        pub async fn accept(&mut self) -> io::Result<ServerStream> {
            self.next.connect().await?;
            let fresh = create(&self.name, false)?;
            Ok(std::mem::replace(&mut self.next, fresh))
        }

        /// The pipe disappears with its last handle.
        pub fn close(self) {}
    }

    /// Process id of the connected client.
    pub fn peer_pid(s: &ServerStream) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        let mut pid = 0u32;
        let ok = unsafe {
            windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId(s.as_raw_handle() as HANDLE, &mut pid)
        };
        (ok != 0).then_some(pid)
    }

    fn create(name: &str, first: bool) -> io::Result<NamedPipeServer> {
        let sd = security::OwnerOnly::new()?;
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(first).reject_remote_clients(true);
        let mut attrs = sd.attributes();
        let attrs: *mut windows_sys::Win32::Security::SECURITY_ATTRIBUTES = &mut attrs;
        unsafe { opts.create_with_security_attributes_raw(name, attrs.cast()) }
    }

    /// A security descriptor that grants access to the current user and SYSTEM only. The
    /// default DACL of a pipe also gives Everyone read access, which would let other users
    /// on the machine read terminal output.
    mod security {
        use std::io;
        use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
        use windows_sys::Win32::Security::Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
        };
        use windows_sys::Win32::Security::{
            GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        };
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        pub struct OwnerOnly(PSECURITY_DESCRIPTOR);

        impl OwnerOnly {
            pub fn new() -> io::Result<OwnerOnly> {
                let sid = current_user_sid()?;
                let sddl = super::super::owner_only_sddl(&sid);
                let wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
                let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
                let ok = unsafe {
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        wide.as_ptr(),
                        SDDL_REVISION_1,
                        &mut sd,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(OwnerOnly(sd))
            }

            pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
                SECURITY_ATTRIBUTES {
                    nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: self.0,
                    bInheritHandle: 0,
                }
            }
        }

        impl Drop for OwnerOnly {
            fn drop(&mut self) {
                unsafe { LocalFree(self.0) };
            }
        }

        /// The SID of the user running this process, as `S-1-5-21-…`.
        fn current_user_sid() -> io::Result<String> {
            unsafe {
                let mut token: HANDLE = std::ptr::null_mut();
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut len = 0u32;
                GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
                // u64 elements keep the buffer aligned for TOKEN_USER.
                let mut buf = vec![0u64; (len as usize).div_ceil(8)];
                let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len);
                let err = io::Error::last_os_error();
                CloseHandle(token);
                if ok == 0 {
                    return Err(err);
                }
                let user = &*(buf.as_ptr() as *const TOKEN_USER);
                let mut s: *mut u16 = std::ptr::null_mut();
                if ConvertSidToStringSidW(user.User.Sid, &mut s) == 0 {
                    return Err(io::Error::last_os_error());
                }
                let n = (0..).take_while(|&i| *s.add(i) != 0).count();
                let sid = String::from_utf16_lossy(std::slice::from_raw_parts(s, n));
                LocalFree(s.cast());
                Ok(sid)
            }
        }
    }
}

/// SDDL for the Windows pipe: protected DACL (no inherited entries) with full access for the
/// given user SID and for SYSTEM, nothing for anyone else.
pub fn owner_only_sddl(user_sid: &str) -> String {
    format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;SY)")
}

#[cfg(test)]
mod tests {
    #[test]
    fn sddl_grants_only_user_and_system() {
        assert_eq!(
            super::owner_only_sddl("S-1-5-21-1-2-3-1001"),
            "D:P(A;;GA;;;S-1-5-21-1-2-3-1001)(A;;GA;;;SY)"
        );
    }
}
