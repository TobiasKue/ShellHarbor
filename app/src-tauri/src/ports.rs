//! Liveness of local dev servers: is anything accepting connections on a loopback port?

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

/// A refused connect on loopback returns at once; the timeout only matters for a
/// listener that does not accept (full backlog, firewall).
const TIMEOUT: Duration = Duration::from_millis(200);

/// True if a server listens on `port` on 127.0.0.1 or ::1 (Node binds "localhost" to ::1
/// only on some systems).
pub fn listening(port: u16) -> bool {
    [
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
    ]
    .iter()
    .any(|addr| TcpStream::connect_timeout(addr, TIMEOUT).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn sees_a_listener() {
        // No check after drop: in a parallel test run another socket may take the
        // freed port at once, which made that assertion flaky.
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        assert!(listening(l.local_addr().unwrap().port()));
    }
}
