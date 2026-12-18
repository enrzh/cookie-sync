//! The HTTP API over real sockets, byte for byte where clients could notice.
//! The same behaviour is also checked from JavaScript in test/unit/server.test.ts.

use cookie_sync_server::{Config, MAX_BODY, MAX_WAITERS, Server, serve, store::Store};
use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

struct Srv {
    addr: String,
    dir: PathBuf,
}

impl Drop for Srv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn tempdir() -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let d = std::env::temp_dir().join(format!("cookie-sync-rs-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&d).unwrap();
    d
}

async fn start_in(dir: PathBuf, cfg: Config) -> Srv {
    let store = Store::open(dir.join("sync.db").to_str().unwrap(), cfg.max_spaces, cfg.max_rows).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    tokio::spawn(serve(listener, Server::new(store, &cfg), std::future::pending()));
    Srv { addr, dir }
}

async fn start(cfg: Config) -> Srv {
    start_in(tempdir(), cfg).await
}

fn cfg() -> Config {
    Config { wait: Duration::from_millis(1500), ..Config::default() }
}

struct Res {
    status: u16,
    head: String,
    body: String,
}

impl Res {
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    }
}

async fn raw(addr: &str, req: &[u8]) -> Res {
    let s = TcpStream::connect(addr).await.unwrap();
    let (mut rd, mut wr) = s.into_split();
    let req = req.to_vec();
    // write while reading: the server may answer and close before it has read everything
    // (keep the write half open until the answer is read: dropping it half-closes, which is a disconnect)
    let writer = tokio::spawn(async move {
        let _ = wr.write_all(&req).await;
        wr
    });
    let mut buf = Vec::new();
    let _ = rd.read_to_end(&mut buf).await;
    drop(writer.await);
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.get(9..12).and_then(|s| s.parse().ok()).unwrap_or(0);
    Res { status, head: head.to_string(), body: body.to_string() }
}

fn request(method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut r = format!("{method} {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n");
    for (k, v) in headers {
        r.push_str(&format!("{k}: {v}\r\n"));
    }
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding") || k.eq_ignore_ascii_case("content-length")) {
        r.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    r.push_str("\r\n");
    [r.as_bytes(), body].concat()
}

async fn sync(addr: &str, token: &str, body: &str) -> Res {
    let auth = format!("Bearer {token}");
    raw(addr, &request("POST", "/v1/sync", &[("Authorization", &auth), ("Content-Type", "application/json")], body.as_bytes())).await
}

fn tok() -> String {
    static N: AtomicU32 = AtomicU32::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    format!("{}{:0>11}", "T".repeat(32), format!("{}x{n}", std::process::id()))
}

fn id(n: impl std::fmt::Display) -> String {
    format!("{:x<43}", format!("rec{n}"))
}

fn change(n: impl std::fmt::Display, t: i64, data: &str) -> String {
    format!(r#"{{"id":"{}","t":{t},"data":"{data}"}}"#, id(n))
}

const JSON: &str = "application/json;charset=utf-8";

#[tokio::test]
async fn alive_and_unknown_routes() {
    let s = start(cfg()).await;
    for (m, p) in [("GET", "/alive"), ("POST", "/alive?x=1"), ("DELETE", "/alive"), ("GET", "/./alive"), ("GET", "/x/../alive")] {
        let r = raw(&s.addr, &request(m, p, &[], b"")).await;
        assert_eq!((r.status, r.body.as_str()), (200, "ok"), "{m} {p}");
        assert_eq!(r.header("content-type").as_deref(), Some("text/plain;charset=utf-8"));
        assert_eq!(r.header("cache-control").as_deref(), Some("no-store"));
    }
    let head = raw(&s.addr, &request("HEAD", "/alive", &[], b"")).await;
    assert_eq!((head.status, head.body.as_str()), (200, ""));
    for (m, p) in [
        ("GET", "/nope"),
        ("GET", "/v1/sync"),
        ("PUT", "/v1/sync"),
        ("POST", "/v1/sync/"),
        ("POST", "/v1/%73ync"),
        ("POST", "/ALIVE"),
        ("GET", "/alive/."),
    ] {
        let r = raw(&s.addr, &request(m, p, &[], b"{}")).await;
        assert_eq!((r.status, r.body.as_str()), (404, r#"{"error":"not found"}"#), "{m} {p}");
        assert_eq!(r.header("content-type").as_deref(), Some(JSON));
        assert_eq!(r.header("cache-control").as_deref(), Some("no-store"));
    }
}

#[tokio::test]
async fn no_cors_so_web_pages_cannot_call_it() {
    let s = start(cfg()).await;
    let r = raw(
        &s.addr,
        &request("OPTIONS", "/v1/sync", &[("Origin", "https://evil.example"), ("Access-Control-Request-Method", "POST")], b""),
    )
    .await;
    assert_eq!(r.status, 404);
    assert!(!r.head.to_ascii_lowercase().contains("access-control"), "{}", r.head);
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    let auth = format!("Bearer {t}");
    let r = raw(&s.addr, &request("POST", "/v1/sync", &[("Authorization", &auth), ("Origin", "https://evil.example")], b"{}")).await;
    assert_eq!(r.status, 200);
    assert!(!r.head.to_ascii_lowercase().contains("access-control"));
}

#[tokio::test]
async fn auth() {
    let s = start(cfg()).await;
    let unauthorized = (401, r#"{"error":"unauthorized"}"#.to_string());
    let r = raw(&s.addr, &request("POST", "/v1/sync", &[], b"{}")).await;
    assert_eq!((r.status, r.body), unauthorized);
    let t = tok();
    for h in [
        format!("bearer {t}"),
        format!("Bearer {t}x"),
        format!("Bearer  {t}"),
        format!("Bearer {}", &t[1..]),
        format!("Bearer {}+", &t[1..]),
        "Bearer short".into(),
    ] {
        let r = raw(&s.addr, &request("POST", "/v1/sync", &[("Authorization", &h)], b"{}")).await;
        assert_eq!((r.status, r.body), unauthorized, "{h}");
    }
    let h = format!("Bearer {t}");
    let r = raw(&s.addr, &request("POST", "/v1/sync", &[("Authorization", &h), ("Authorization", &h)], b"{}")).await;
    assert_eq!((r.status, r.body), unauthorized, "two headers");
    let r = sync(&s.addr, &t, r#"{"since":0}"#).await;
    assert_eq!((r.status, r.body.as_str()), (403, r#"{"error":"unknown key"}"#));
}

#[tokio::test]
async fn create_and_server_full() {
    let s = start(cfg()).await;
    let t = tok();
    let r = sync(&s.addr, &t, r#"{"since":0,"create":true}"#).await;
    assert_eq!((r.status, r.body.as_str()), (200, r#"{"changes":[],"seq":0,"more":false}"#));
    assert_eq!(r.header("content-type").as_deref(), Some(JSON));
    assert_eq!(sync(&s.addr, &t, r#"{"since":0,"create":true}"#).await.status, 200);
    let r = sync(&s.addr, &tok(), r#"{"create":true}"#).await;
    assert_eq!((r.status, r.body.as_str()), (403, r#"{"error":"server full"}"#));
    // the order of checks: a bad body is a bad request even for an unknown key; create counts by truthiness
    assert_eq!(sync(&s.addr, &tok(), r#"{"since":"0","create":true}"#).await.status, 400);
    let s2 = start(Config { max_spaces: 3, ..cfg() }).await;
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":"yes"}"#).await.status, 200);
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":[]}"#).await.status, 200);
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":0}"#).await.body, r#"{"error":"unknown key"}"#);
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":""}"#).await.body, r#"{"error":"unknown key"}"#);
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":1}"#).await.status, 200);
    assert_eq!(sync(&s2.addr, &tok(), r#"{"create":1}"#).await.body, r#"{"error":"server full"}"#);
}

#[tokio::test]
async fn unknown_keys_cannot_send_large_bodies() {
    let s = start(cfg()).await;
    let pad = format!(r#"{{"since":0,"create":true,"pad":"{}"}}"#, "x".repeat(100_000));
    assert_eq!(sync(&s.addr, &tok(), &pad).await.body, r#"{"error":"unknown key"}"#);
    let ok = format!(r#"{{"create":true,"pad":"{}"}}"#, "x".repeat(4096 - 24));
    assert_eq!(ok.len(), 4096);
    let over = format!(r#"{{"create":true,"pad":"{}"}}"#, "x".repeat(4097 - 24));
    assert_eq!(sync(&s.addr, &tok(), &over).await.body, r#"{"error":"unknown key"}"#);
    // without a length (chunked) there is no way to tell: refused
    let auth = format!("Bearer {}", tok());
    let r = raw(
        &s.addr,
        &request(
            "POST",
            "/v1/sync",
            &[("Authorization", &auth), ("Transfer-Encoding", "chunked")],
            b"10\r\n{\"create\":true} \r\n0\r\n\r\n",
        ),
    )
    .await;
    assert_eq!((r.status, r.body.as_str()), (403, r#"{"error":"unknown key"}"#));
    assert_eq!(sync(&s.addr, &tok(), &ok).await.status, 200);
}

#[tokio::test]
async fn bodies_over_16_mib_are_refused_first() {
    let s = start(cfg()).await;
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    // Content-Length over the limit: 413 before routing and auth, empty body, connection closed
    for (path, auth) in [("/v1/sync", format!("Bearer {t}")), ("/v1/sync", String::new()), ("/alive", String::new())] {
        let head = format!("POST {path} HTTP/1.1\r\nHost: test\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n", MAX_BODY + 1);
        let r = raw(&s.addr, head.as_bytes()).await;
        assert_eq!((r.status, r.body.as_str()), (413, ""), "{path} {auth}");
        assert_eq!(r.header("connection").as_deref(), Some("close"));
    }
    // exactly 16 MiB is read
    let body = format!(r#"{{"since":0,"pad":"{}"}}"#, "x".repeat(MAX_BODY - 20));
    assert_eq!(body.len(), MAX_BODY);
    let r = sync(&s.addr, &t, &body).await;
    assert_eq!((r.status, r.body.as_str()), (200, r#"{"changes":[],"seq":0,"more":false}"#));
    // chunked: refused once more than 16 MiB has arrived
    let auth = format!("Bearer {t}");
    let mut req = request("POST", "/v1/sync", &[("Authorization", &auth), ("Transfer-Encoding", "chunked")], b"");
    let chunk = vec![b' '; 1 << 20];
    for _ in 0..17 {
        req.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
        req.extend_from_slice(&chunk);
        req.extend_from_slice(b"\r\n");
    }
    req.extend_from_slice(b"0\r\n\r\n");
    assert_eq!(raw(&s.addr, &req).await.status, 413);
}

#[tokio::test]
async fn bad_requests() {
    let s = start(cfg()).await;
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    let many = (0..2001).map(|i| change(i, 1, "")).collect::<Vec<_>>().join(",");
    let long = "x".repeat(20_000);
    for b in [
        "",
        "not json",
        "[]",
        "null",
        "5",
        r#"{"since":"0"}"#,
        r#"{"since":1.5}"#,
        r#"{"since":null}"#,
        r#"{"changes":{}}"#,
        r#"{"changes":[null]}"#,
        r#"{"changes":[{"id":"x","t":1,"data":""}]}"#,
        &format!(r#"{{"changes":[{}]}}"#, change(9, 1, &long)),
        &format!(r#"{{"changes":[{many}]}}"#),
        r#"{"since":0} x"#,
        r#"{"since":01}"#,
    ] {
        let r = sync(&s.addr, &t, b).await;
        assert_eq!((r.status, r.body.as_str()), (400, r#"{"error":"bad request"}"#), "{}", &b[..b.len().min(60)]);
    }
    // what JavaScript accepts
    for b in ["\u{feff}{\"since\":0}", "  {\"since\":1.0e0,\"wait\":0}  ", r#"{"since":-0,"x":1e400}"#, r#"{"since":2,"since":0}"#] {
        assert_eq!(sync(&s.addr, &t, b).await.status, 200, "{b}");
    }
}

#[tokio::test]
async fn write_read_last_write_wins() {
    let s = start(cfg()).await;
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    let r =
        sync(&s.addr, &t, &format!(r#"{{"since":9007199254740991,"changes":[{},{}]}}"#, change(1, 100, "a"), change(2, 100, "b"))).await;
    assert_eq!(r.body, r#"{"changes":[],"seq":2,"more":false}"#);
    let r = sync(&s.addr, &t, r#"{"since":0}"#).await;
    let want = format!(
        r#"{{"changes":[{{"id":"{}","t":100,"seq":1,"data":"a"}},{{"id":"{}","t":100,"seq":2,"data":"b"}}],"seq":2,"more":false}}"#,
        id(1),
        id(2)
    );
    assert_eq!(r.body, want);
    sync(&s.addr, &t, &format!(r#"{{"changes":[{},{},{}]}}"#, change(1, 99, "old"), change(2, 100, "same"), change(1, 101, "new"))).await;
    let r = sync(&s.addr, &t, r#"{"since":2}"#).await;
    assert_eq!(r.body, format!(r#"{{"changes":[{{"id":"{}","t":101,"seq":3,"data":"new"}}],"seq":3,"more":false}}"#, id(1)));
    // a clock far in the future is capped at 5 s ahead
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change("f", now + 1_000_000_000, "f"))).await;
    let r = sync(&s.addr, &t, r#"{"since":3}"#).await;
    let tt: i64 = r.body.split("\"t\":").nth(1).unwrap().split(',').next().unwrap().parse().unwrap();
    assert!(tt <= now + 6000 && tt >= now + 4000, "{tt}");
    // escapes come back as JSON.stringify writes them; an unpaired surrogate is stored as U+FFFD
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change("e", 1, r#"q\"b\\s\u0001\n\ud800é"#))).await;
    let r = sync(&s.addr, &t, r#"{"since":4}"#).await;
    assert_eq!(
        r.body,
        format!(
            "{{\"changes\":[{{\"id\":\"{}\",\"t\":1,\"seq\":5,\"data\":\"q\\\"b\\\\s\\u0001\\n\u{FFFD}é\"}}],\"seq\":5,\"more\":false}}",
            id("e")
        )
    );
    // since beyond the server's seq answers with the server's seq; a negative since as JavaScript did
    assert_eq!(sync(&s.addr, &t, r#"{"since":999999}"#).await.body, r#"{"changes":[],"seq":5,"more":false}"#);
    let t2 = tok();
    let s2 = start(cfg()).await;
    sync(&s2.addr, &t2, r#"{"create":true}"#).await;
    assert_eq!(sync(&s2.addr, &t2, r#"{"since":-5}"#).await.body, r#"{"changes":[],"seq":-5,"more":true}"#);
}

#[tokio::test]
async fn paging() {
    let s = start(cfg()).await;
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    for part in 0..5 {
        let list = (0..300).map(|i| change(format!("p{}", part * 300 + i), 1, "d")).collect::<Vec<_>>().join(",");
        assert_eq!(sync(&s.addr, &t, &format!(r#"{{"changes":[{list}]}}"#)).await.status, 200);
    }
    let r = sync(&s.addr, &t, r#"{"since":0}"#).await;
    assert_eq!(r.body.matches("\"id\"").count(), 1000);
    assert!(r.body.ends_with(r#"],"seq":1000,"more":true}"#));
    let r = sync(&s.addr, &t, r#"{"since":1000}"#).await;
    assert_eq!(r.body.matches("\"id\"").count(), 500);
    assert!(r.body.ends_with(r#"],"seq":1500,"more":false}"#));
}

#[tokio::test]
async fn max_rows() {
    let s = start(Config { max_rows: 3, ..cfg() }).await;
    let t = tok();
    let list = (1..=4).map(|i| change(i, 1, "d")).collect::<Vec<_>>().join(",");
    sync(&s.addr, &t, &format!(r#"{{"create":true,"changes":[{list}]}}"#)).await;
    assert!(sync(&s.addr, &t, r#"{"since":0}"#).await.body.ends_with(r#""seq":3,"more":false}"#));
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change(1, 2, "upd"))).await; // updates still work when full
    assert!(sync(&s.addr, &t, r#"{"since":3}"#).await.body.contains(r#""data":"upd""#));
}

async fn waiting(addr: &str, token: &str, since: i64) -> TcpStream {
    let body = format!(r#"{{"since":{since},"wait":true}}"#);
    let auth = format!("Bearer {token}");
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(&request("POST", "/v1/sync", &[("Authorization", &auth)], body.as_bytes())).await.unwrap();
    s
}

#[tokio::test]
async fn long_poll() {
    let s = start(cfg()).await;
    let (t, t2) = (tok(), tok());
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    // wakes up on a change
    let start = Instant::now();
    let poll = {
        let (a, t) = (s.addr.clone(), t.clone());
        tokio::spawn(async move { sync(&a, &t, r#"{"since":0,"wait":true}"#).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    sync(&s.addr, &t, &format!(r#"{{"since":9007199254740991,"changes":[{}]}}"#, change("w", 1, "w"))).await;
    let r = poll.await.unwrap();
    assert!(start.elapsed() < Duration::from_millis(1200));
    assert_eq!(r.body, format!(r#"{{"changes":[{{"id":"{}","t":1,"seq":1,"data":"w"}}],"seq":1,"more":false}}"#, id("w")));
    // nothing new: answers after the wait time; a write that changes nothing does not wake it
    let start = Instant::now();
    let poll = {
        let (a, t) = (s.addr.clone(), t.clone());
        tokio::spawn(async move { sync(&a, &t, r#"{"since":1,"wait":true}"#).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change("w", 1, "same t"))).await;
    assert_eq!(poll.await.unwrap().body, r#"{"changes":[],"seq":1,"more":false}"#);
    assert!(start.elapsed() >= Duration::from_millis(1450), "{:?}", start.elapsed());
    // already behind: answers at once
    let start = Instant::now();
    sync(&s.addr, &t, r#"{"since":0,"wait":true}"#).await;
    assert!(start.elapsed() < Duration::from_millis(500));
    // other spaces are not woken
    let s3 = start_in(tempdir(), Config { max_spaces: 2, ..cfg() }).await;
    sync(&s3.addr, &t, r#"{"create":true}"#).await;
    sync(&s3.addr, &t2, r#"{"create":true}"#).await;
    let start = Instant::now();
    let poll = {
        let (a, t2) = (s3.addr.clone(), t2.clone());
        tokio::spawn(async move { sync(&a, &t2, r#"{"since":0,"wait":true}"#).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    sync(&s3.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change("o", 1, "o"))).await;
    poll.await.unwrap();
    assert!(start.elapsed() >= Duration::from_millis(1450));
}

#[tokio::test]
async fn at_most_64_long_polls_per_space_and_clients_that_leave_free_their_place() {
    let s = start(Config { wait: Duration::from_secs(3), ..cfg() }).await;
    let t = tok();
    sync(&s.addr, &t, r#"{"create":true}"#).await;
    let mut held = Vec::new();
    for _ in 0..MAX_WAITERS {
        held.push(waiting(&s.addr, &t, 0).await);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let start = Instant::now();
    let r = sync(&s.addr, &t, r#"{"since":0,"wait":true}"#).await;
    assert_eq!(r.body, r#"{"changes":[],"seq":0,"more":false}"#);
    assert!(start.elapsed() < Duration::from_millis(500), "over the limit answers at once");
    drop(held); // the clients go away mid-poll
    tokio::time::sleep(Duration::from_millis(300)).await;
    let start = Instant::now();
    let poll = {
        let (a, t) = (s.addr.clone(), t.clone());
        tokio::spawn(async move { sync(&a, &t, r#"{"since":0,"wait":true}"#).await })
    };
    tokio::time::sleep(Duration::from_millis(800)).await;
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change("z", 1, "z"))).await;
    assert!(poll.await.unwrap().body.contains("\"seq\":1"));
    let took = start.elapsed();
    assert!(took >= Duration::from_millis(800) && took < Duration::from_millis(2500), "waited again, then woke: {took:?}");
}

#[tokio::test]
async fn keeps_going_on_a_database_from_the_bun_server() {
    // the schema of 1.0.0 to 1.2.0, written without this server, with records and a sequence number
    let dir = tempdir();
    let db = Connection::open(dir.join("sync.db")).unwrap();
    db.execute_batch(cookie_sync_server::store::SCHEMA).unwrap();
    let t = tok();
    let space: String = {
        use sha2::Digest;
        sha2::Sha256::digest(t.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
    };
    db.execute("INSERT INTO space VALUES(?,2)", [&space]).unwrap();
    db.execute("INSERT INTO rec VALUES(?,?,5,1,'one')", [&space, &id(1)]).unwrap();
    db.execute("INSERT INTO rec VALUES(?,?,6.0,2,'two')", [&space, &id(2)]).unwrap(); // a double, as JavaScript binds numbers
    drop(db);
    let s = start_in(dir.clone(), cfg()).await;
    let r = sync(&s.addr, &t, r#"{"since":0}"#).await;
    assert_eq!(
        r.body,
        format!(
            r#"{{"changes":[{{"id":"{}","t":5,"seq":1,"data":"one"}},{{"id":"{}","t":6,"seq":2,"data":"two"}}],"seq":2,"more":false}}"#,
            id(1),
            id(2)
        )
    );
    assert_eq!(sync(&s.addr, &tok(), r#"{"create":true}"#).await.body, r#"{"error":"server full"}"#);
    sync(&s.addr, &t, &format!(r#"{{"changes":[{}]}}"#, change(3, 7, "three"))).await;
    assert_eq!(
        sync(&s.addr, &t, r#"{"since":2}"#).await.body,
        format!(r#"{{"changes":[{{"id":"{}","t":7,"seq":3,"data":"three"}}],"seq":3,"more":false}}"#, id(3))
    );
    let db = Connection::open(dir.join("sync.db")).unwrap();
    let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
    assert_eq!(mode, "wal");
    let types: String = db.query_row("SELECT typeof(t)||typeof(seq)||typeof(data) FROM rec WHERE seq=3", [], |r| r.get(0)).unwrap();
    assert_eq!(types, "integerintegertext");
}

/// Sends a request, then shuts down the sending side, as `printf … | nc` does, and reads the answer.
async fn half_closed(addr: &str, req: &[u8]) -> (Res, Duration) {
    let start = Instant::now();
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(req).await.unwrap();
    s.shutdown().await.unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    (Res { status: head.get(9..12).and_then(|s| s.parse().ok()).unwrap_or(0), head: head.into(), body: body.into() }, start.elapsed())
}

#[tokio::test]
async fn clients_that_stop_sending_still_get_their_answer() {
    let s = start(Config { wait: Duration::from_secs(5), ..cfg() }).await;
    let t = tok();
    let auth = format!("Bearer {t}");
    let (r, _) = half_closed(&s.addr, b"GET /alive HTTP/1.1\r\nHost: test\r\n\r\n").await;
    assert_eq!((r.status, r.body.as_str()), (200, "ok"));
    let (r, _) = half_closed(&s.addr, &request("POST", "/v1/sync", &[("Authorization", &auth)], br#"{"create":true}"#)).await;
    assert_eq!((r.status, r.body.as_str()), (200, r#"{"changes":[],"seq":0,"more":false}"#));
    // a long poll ends when the client stops sending; a client still reading gets the (empty) answer at once
    let (r, took) = half_closed(&s.addr, &request("POST", "/v1/sync", &[("Authorization", &auth)], br#"{"since":0,"wait":true}"#)).await;
    assert_eq!((r.status, r.body.as_str()), (200, r#"{"changes":[],"seq":0,"more":false}"#));
    assert!(took < Duration::from_secs(2), "{took:?}");
    // a body cut short is a bad request, without waiting for the idle timeout
    let mut req = request("POST", "/v1/sync", &[("Authorization", &auth), ("Content-Length", "50")], b"");
    req.extend_from_slice(br#"{"since":0}"#);
    let (r, took) = half_closed(&s.addr, &req).await;
    assert_eq!((r.status, r.body.as_str()), (400, r#"{"error":"bad request"}"#));
    assert!(took < Duration::from_secs(2), "{took:?}");
}
