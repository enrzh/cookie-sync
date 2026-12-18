//! cookie-sync-server: configured with environment variables, like the Bun server it replaces.
//!   DATA_DIR    directory for sync.db (default /data)
//!   PORT        listening port (default 8080)
//!   HOST        listening address (default 0.0.0.0)
//!   MAX_SPACES  sync spaces (= sync codes) this server accepts; first come, first served (default 1)
//!   MAX_ROWS    records per space (default 50000)
//! `cookie-sync-server --health` checks a running server on PORT (for container health checks).

#![forbid(unsafe_code)]

use cookie_sync_server::{Config, Server, serve, store::Store};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::process::ExitCode;
use std::time::Duration;

/// A positive whole number from the environment, read as JavaScript's `Number()` would read it, else `default`.
fn int(name: &str, default: i64) -> i64 {
    std::env::var(name).ok().and_then(|v| js_number(&v)).and_then(cookie_sync_server::json::safe_int).filter(|n| *n > 0).unwrap_or(default)
}

fn js_number(s: &str) -> Option<f64> {
    let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}');
    if s.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.len() > 2 && s[..2].eq_ignore_ascii_case(prefix) {
            return u64::from_str_radix(&s[2..], radix).ok().map(|n| n as f64);
        }
    }
    let lower = s.to_ascii_lowercase();
    if lower.contains("inf") || lower.contains("nan") {
        return None; // never a valid setting; Rust would read "inf", JavaScript only "Infinity"
    }
    s.parse().ok()
}

fn health(host: &str, port: i64) -> ExitCode {
    let host = match host {
        "0.0.0.0" => "127.0.0.1",
        "::" | "[::]" => "::1",
        h => h.trim_start_matches('[').trim_end_matches(']'),
    };
    let check = || -> std::io::Result<bool> {
        let addr = (host, port as u16).to_socket_addrs()?.next().ok_or(std::io::ErrorKind::NotFound)?;
        let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
        s.set_read_timeout(Some(Duration::from_secs(5)))?;
        s.write_all(b"GET /alive HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut r = Vec::new();
        s.take(4096).read_to_end(&mut r)?;
        Ok(r.starts_with(b"HTTP/1.1 200 ") && r.ends_with(b"\r\n\r\nok"))
    };
    match check() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => {
            eprintln!("unhealthy: unexpected answer from {host}:{port}/alive");
            ExitCode::FAILURE
        }
        Err(e) => {
            eprintln!("unhealthy: {host}:{port}: {e}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let data = std::env::var("DATA_DIR").unwrap_or_else(|_| "/data".into());
    let port = int("PORT", 8080);
    let host = std::env::var("HOST").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "0.0.0.0".into()); // inside a container; restrict the published port in docker-compose
    let cfg = Config { max_spaces: int("MAX_SPACES", 1), max_rows: int("MAX_ROWS", 50_000), ..Config::default() };

    match std::env::args().nth(1).as_deref() {
        None => {}
        Some("--health") => return health(&host, port),
        Some("--version" | "-V") => {
            println!("cookie-sync-server {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        Some(a) => {
            eprintln!(
                "usage: cookie-sync-server [--health | --version]\nsettings: DATA_DIR, PORT, HOST, MAX_SPACES, MAX_ROWS (see README.md){}",
                if a == "--help" || a == "-h" { "" } else { "\nunknown argument" }
            );
            return if a == "--help" || a == "-h" { ExitCode::SUCCESS } else { ExitCode::from(2) };
        }
    }

    let store = match Store::open(&format!("{data}/sync.db"), cfg.max_spaces, cfg.max_rows) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("cannot open {data}/sync.db: {e}");
            return ExitCode::FAILURE;
        }
    };
    let rt = match tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let srv = Server::new(store, &cfg);
    let code = rt.block_on(async {
        let Ok(port16) = u16::try_from(port) else {
            eprintln!("invalid PORT {port}");
            return ExitCode::FAILURE;
        };
        let listener = match tokio::net::TcpListener::bind((host.trim_start_matches('[').trim_end_matches(']'), port16)).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("cannot listen on {host}:{port}: {e}");
                return ExitCode::FAILURE;
            }
        };
        let port = listener.local_addr().map_or(port16, |a| a.port());
        let n = cfg.max_spaces;
        println!("cookie-sync on {host}:{port} (max {n} sync space{})", if n == 1 { "" } else { "s" });
        serve(listener, srv, stop()).await;
        ExitCode::SUCCESS
    });
    rt.shutdown_timeout(Duration::from_secs(1)); // drops open requests, then the database is closed cleanly
    code
}

/// SIGTERM (docker stop) or SIGINT. As PID 1 in a container, SIGTERM would otherwise be ignored.
async fn stop() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else {
            return std::future::pending().await;
        };
        tokio::select! { _ = term.recv() => {}, _ = int.recv() => {} }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::js_number;

    #[test]
    fn numbers_from_the_environment_as_javascript_reads_them() {
        for (s, want) in [
            ("", Some(0.0)),
            (" 5 ", Some(5.0)),
            ("0x10", Some(16.0)),
            ("1e3", Some(1000.0)),
            ("5.0", Some(5.0)),
            ("+3", Some(3.0)),
            ("-2", Some(-2.0)),
        ] {
            assert_eq!(js_number(s), want, "{s}");
        }
        for s in ["abc", "5x", "inf", "NaN", "Infinity", "-0x10", "1_000"] {
            assert!(js_number(s).is_none_or(|n| !n.is_finite()), "{s}");
        }
    }
}
