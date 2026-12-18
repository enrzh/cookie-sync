//! Cookie Sync server: a zero-knowledge sync store. It only ever sees opaque ids, timestamps and
//! ciphertext. The wire protocol and the SQLite schema are those of the original Bun server
//! (`server.ts` up to 1.2.0) and are frozen: older extensions and servers share them; add, don't change.

#![forbid(unsafe_code)]

pub mod json;
pub mod store;

use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use store::Store;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

pub const MAX_BODY: usize = 16 * 1024 * 1024;
pub const MAX_WAITERS: usize = 64; // concurrent long polls per space
const MAX_PROBE: u64 = 4096; // body size an unknown key may send (a "create"/"join" probe)
const IDLE: Duration = Duration::from_secs(60);

pub struct Config {
    pub max_spaces: i64,
    pub max_rows: i64,
    /// How long a long poll waits for a change.
    pub wait: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Config { max_spaces: 1, max_rows: 50_000, wait: Duration::from_secs(20) }
    }
}

type Waiters = HashMap<String, HashMap<u64, oneshot::Sender<()>>>;

pub struct Server {
    wait: Duration,
    db: Mutex<Store>,
    waiters: Mutex<Waiters>,
    next: AtomicU64,
}

type Res = Response<Full<Bytes>>;

/// Locks, ignoring poisoning: nothing panics while holding these locks, and the data stays consistent.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn json(status: StatusCode, body: String) -> Res {
    let mut r = Response::new(Full::new(Bytes::from(body)));
    *r.status_mut() = status;
    r.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json;charset=utf-8"));
    r
}

fn error(status: StatusCode, msg: &str) -> Res {
    json(status, format!("{{\"error\":\"{msg}\"}}"))
}

fn too_large() -> Res {
    let mut r = Response::new(Full::new(Bytes::new()));
    *r.status_mut() = StatusCode::PAYLOAD_TOO_LARGE;
    r.headers_mut().insert(CONNECTION, HeaderValue::from_static("close"));
    r
}

/// The path as a WHATWG URL parser sees it (what `new URL(req.url).pathname` gave the old server):
/// without query and fragment, `\` read as `/`, and `.`/`..` segments (also as `%2e`) resolved.
pub fn url_path(target: &str) -> String {
    let path = target.split(['?', '#']).next().unwrap_or("");
    let Some(rest) = path.strip_prefix(['/', '\\']) else { return path.to_string() };
    let segs: Vec<&str> = rest.split(['/', '\\']).collect();
    let mut out: Vec<&str> = Vec::new();
    for (i, seg) in segs.iter().enumerate() {
        let last = i + 1 == segs.len();
        let lower = seg.to_ascii_lowercase();
        if matches!(lower.as_str(), ".." | ".%2e" | "%2e." | "%2e%2e") {
            out.pop();
            if last {
                out.push("");
            }
        } else if matches!(lower.as_str(), "." | "%2e") {
            if last {
                out.push("");
            }
        } else {
            out.push(seg);
        }
    }
    format!("/{}", out.join("/"))
}

/// The token from `Authorization: Bearer <43 characters of base64url>`, as the old server's regex read it.
fn token(req: &Request<Incoming>) -> Option<&[u8]> {
    let mut all = req.headers().get_all(AUTHORIZATION).iter();
    let (v, None) = (all.next()?, all.next()) else { return None }; // several are joined with ", ": no match
    let t = v.as_bytes().strip_prefix(b"Bearer ")?;
    (t.len() == 43 && t.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')).then_some(t)
}

fn content_length(req: &Request<Incoming>) -> Option<u64> {
    req.headers().get(CONTENT_LENGTH)?.to_str().ok()?.trim().parse().ok()
}

enum BodyError {
    TooLarge,
    Broken,
}

/// Reads the whole body, up to `MAX_BODY`; gives up when the client sends nothing for a minute.
async fn read_body(body: Incoming, hint: Option<u64>) -> Result<Vec<u8>, BodyError> {
    let mut body = body;
    let mut buf = Vec::with_capacity(hint.unwrap_or(0).min(MAX_BODY as u64) as usize);
    loop {
        match tokio::time::timeout(IDLE, body.frame()).await {
            Ok(None) => return Ok(buf),
            Ok(Some(Ok(frame))) => {
                if let Ok(data) = frame.into_data() {
                    if buf.len() + data.len() > MAX_BODY {
                        return Err(BodyError::TooLarge);
                    }
                    buf.extend_from_slice(&data);
                }
            }
            Ok(Some(Err(_))) | Err(_) => return Err(BodyError::Broken),
        }
    }
}

/// Removes a long poll from its space's waiters when it ends, also when the client goes away
/// (hyper then drops the request's future, and with it this guard).
struct Waiting<'a> {
    srv: &'a Server,
    space: &'a str,
    id: u64,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut w = lock(&self.srv.waiters);
        if let Some(set) = w.get_mut(self.space) {
            set.remove(&self.id);
            if set.is_empty() {
                w.remove(self.space);
            }
        }
    }
}

impl Server {
    pub fn new(store: Store, cfg: &Config) -> Arc<Server> {
        Arc::new(Server { wait: cfg.wait, db: Mutex::new(store), waiters: Mutex::new(HashMap::new()), next: AtomicU64::new(0) })
    }

    /// Runs a database call on the blocking thread pool, so a large write doesn't hold up other connections.
    async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&mut Store) -> store::Result<T> + Send + 'static,
    ) -> store::Result<T> {
        let srv = self.clone();
        tokio::task::spawn_blocking(move || f(&mut lock(&srv.db)))
            .await
            .unwrap_or_else(|e| Err(rusqlite::Error::ToSqlConversionFailure(e.into())))
    }

    /// Wakes the long polls of a space. Called with the database locked, right after a write,
    /// so a poll that saw the old sequence number is always registered before it can miss the wake-up.
    fn wake(&self, space: &str) {
        if let Some(set) = lock(&self.waiters).remove(space) {
            for (_, tx) in set {
                let _ = tx.send(());
            }
        }
    }

    pub async fn handle(self: &Arc<Self>, req: Request<Incoming>) -> Res {
        // Over the body limit: refused before anything else, as Bun did.
        if content_length(&req).is_some_and(|n| n > MAX_BODY as u64) {
            return too_large();
        }
        let path = url_path(req.uri().path_and_query().map_or("/", |p| p.as_str()));
        if path == "/alive" {
            let mut r = Response::new(Full::new(Bytes::from_static(b"ok")));
            r.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
            return r;
        }
        if path != "/v1/sync" || req.method() != Method::POST {
            return error(StatusCode::NOT_FOUND, "not found");
        }
        match self.sync(req).await {
            Ok(r) => r,
            Err(e) => {
                eprintln!("{e}"); // never send details to the client
                error(StatusCode::INTERNAL_SERVER_ERROR, "server error")
            }
        }
    }

    async fn sync(self: &Arc<Self>, req: Request<Incoming>) -> store::Result<Res> {
        let Some(token) = token(&req) else { return Ok(error(StatusCode::UNAUTHORIZED, "unauthorized")) };
        // The token is never compared: its SHA-256 is the row key, so lookups leak nothing useful about it.
        let space: String = Sha256::digest(token).iter().map(|b| format!("{b:02x}")).collect();
        let known = lock(&self.db).seq(&space)?.is_some();
        // Unknown keys only ever send a tiny "create"/"join" probe: don't read large bodies for them.
        let len = content_length(&req);
        if !known && !len.is_some_and(|n| n <= MAX_PROBE) {
            return Ok(error(StatusCode::FORBIDDEN, "unknown key"));
        }
        let raw = match read_body(req.into_body(), len).await {
            Ok(raw) => raw,
            Err(BodyError::TooLarge) => return Ok(too_large()),
            Err(BodyError::Broken) => return Ok(error(StatusCode::BAD_REQUEST, "bad request")),
        };
        let body = if raw.len() > 64 * 1024 {
            tokio::task::spawn_blocking(move || json::parse_body(&raw)).await.ok().flatten()
        } else {
            json::parse_body(&raw)
        };
        let Some(body) = body else { return Ok(error(StatusCode::BAD_REQUEST, "bad request")) };

        if !known {
            if !body.create {
                return Ok(error(StatusCode::FORBIDDEN, "unknown key"));
            }
            let s = space.clone();
            if !self.blocking(move |db| db.create(&s)).await? {
                return Ok(error(StatusCode::FORBIDDEN, "server full"));
            }
        }
        if !body.changes.is_empty() {
            let (srv, s, changes) = (self.clone(), space.clone(), body.changes);
            self.blocking(move |db| {
                if db.write(&s, &changes)? {
                    srv.wake(&s);
                }
                Ok(())
            })
            .await?;
        }

        if body.wait {
            let wait = {
                let db = lock(&self.db);
                if db.seq(&space)?.unwrap_or(0) <= body.since {
                    let mut w = lock(&self.waiters);
                    let set = w.entry(space.clone()).or_default();
                    // Over the limit: answer at once, the client polls again.
                    (set.len() < MAX_WAITERS).then(|| {
                        let (tx, rx) = oneshot::channel();
                        let id = self.next.fetch_add(1, Ordering::Relaxed);
                        set.insert(id, tx);
                        (id, rx)
                    })
                } else {
                    None
                }
            };
            if let Some((id, rx)) = wait {
                let _guard = Waiting { srv: self, space: &space, id };
                let _ = tokio::time::timeout(self.wait, rx).await;
            }
        }
        let since = body.since;
        let page = self.blocking(move |db| db.page(&space, since)).await?;
        Ok(json(StatusCode::OK, page))
    }
}

/// Accepts connections until `shutdown` completes. HTTP/1.1 only, like the Bun server.
pub async fn serve(listener: TcpListener, srv: Arc<Server>, shutdown: impl std::future::Future<Output = ()>) {
    let mut http = hyper::server::conn::http1::Builder::new();
    http.timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(IDLE).title_case_headers(true);
    let http = Arc::new(http);
    tokio::pin!(shutdown);
    loop {
        let stream = tokio::select! {
            r = listener.accept() => match r {
                Ok((s, _)) => s,
                Err(e) => {   // e.g. out of file descriptors: wait a little instead of spinning
                    eprintln!("accept: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            () = &mut shutdown => return,
        };
        let _ = stream.set_nodelay(true);
        let (srv, http) = (srv.clone(), http.clone());
        tokio::spawn(async move {
            let svc = hyper::service::service_fn(move |req| {
                let srv = srv.clone();
                async move { Ok::<_, std::convert::Infallible>(srv.handle(req).await) }
            });
            let _ = http.serve_connection(hyper_util::rt::TokioIo::new(stream), svc).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::url_path;

    #[test]
    fn paths_as_a_url_parser_reads_them() {
        for (raw, want) in [
            ("/alive", "/alive"),
            ("/alive?x=1", "/alive"),
            ("/alive#x", "/alive"),
            ("/./alive", "/alive"),
            ("/../alive", "/alive"),
            ("/alive/.", "/alive/"),
            ("/alive/..", "/"),
            ("/v1/%2e/sync", "/v1/sync"),
            ("/v1/%2E%2e/v1/sync", "/v1/sync"),
            ("/v1/./sync", "/v1/sync"),
            ("/x/../v1/sync", "/v1/sync"),
            ("/v1\\sync", "/v1/sync"),
            ("/v1/sync/", "/v1/sync/"),
            ("//v1/sync", "//v1/sync"),
            ("/v1/%73ync", "/v1/%73ync"),
            ("/ALIVE", "/ALIVE"),
            ("*", "*"),
            ("/", "/"),
        ] {
            assert_eq!(url_path(raw), want, "{raw}");
        }
    }
}
