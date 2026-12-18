// The sync server's behaviour on the wire and on disk, which extensions 1.0.0 to 1.2.0 and the old Bun server rely on.
// Runs against the Rust server (built once with cargo, or SERVER_BIN). SERVER_TS=<server.ts of an older release> runs
// the same checks against that Bun server. The database round trip with the old Bun server uses OLD_SERVER, or
// server/server.ts of the v1.2.0 tag when git has it, and is skipped otherwise.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serverCmd } from "../server-cmd";

const CMD = serverCmd(process.env.SERVER_TS);
const dirs: string[] = [], procs: Bun.Subprocess[] = [];
let port = 19400 + Math.floor(Math.random() * 400);
const temp = () => { const d = mkdtempSync(join(tmpdir(), "cookie-sync-unit-")); dirs.push(d); return d; };

const OLD = (() => {   // the Bun server of 1.2.0, for the database round trip
  if (process.env.OLD_SERVER) return process.env.OLD_SERVER;
  const r = Bun.spawnSync(["git", "-C", join(import.meta.dir, "../.."), "show", "v1.2.0:server/server.ts"], { stdout: "pipe", stderr: "ignore" });
  if (r.exitCode !== 0) return "";
  const f = join(temp(), "server.ts"); writeFileSync(f, r.stdout); return f;
})();

async function start(env: Record<string, string> = {}, dir = temp(), cmd = CMD, out: "ignore" | "pipe" = "ignore") {
  const p = Bun.spawn(cmd, { env: { ...process.env, DATA_DIR: dir, PORT: String(++port), HOST: "127.0.0.1", ...env }, stdout: out, stderr: "ignore" });
  procs.push(p);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { if (await fetch(url + "/alive").then(r => r.ok, () => false)) return { url, dir, p }; await Bun.sleep(50); }
  throw new Error("server did not start");
}
const stop = async (p: Bun.Subprocess) => { p.kill(); await p.exited; };
const tok = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const id = (n: number | string) => ("rec" + n).padEnd(43, "x");
const sync = (url: string, token: string, body: any, raw = false, init: RequestInit = {}) =>
  fetch(url + "/v1/sync", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: raw ? body : JSON.stringify(body), ...init })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) as any }));
const spaceOf = (t: string) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
// A request exactly as written (fetch would tidy up paths and headers). The answer ends when the server closes.
const raw = (url: string, text: string) => new Promise<{ status: number, head: string, body: string }>(ok => {
  const u = new URL(url), s = connect(+u.port, u.hostname), got: Buffer[] = [];
  s.on("connect", () => s.write(text)); s.on("data", d => got.push(d)); s.on("error", () => {});
  s.on("close", () => { const t = Buffer.concat(got).toString(), i = t.indexOf("\r\n\r\n"); ok({ status: +t.slice(9, 12), head: t.slice(0, i), body: t.slice(i + 4) }); });
});
const header = (head: string, name: string) => head.split("\r\n").find(l => l.toLowerCase().startsWith(name + ":"))?.slice(name.length + 1).trim();
const post = (path: string, token: string, body: string, extra = "") =>
  `POST ${path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\nAuthorization: Bearer ${token}\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

let A: { url: string };
beforeAll(async () => { A = await start(); });
afterAll(() => { for (const p of procs) p.kill(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("server", () => {
  test("/alive and unknown routes", async () => {
    const a = await fetch(A.url + "/alive");
    expect(await a.text()).toBe("ok");
    expect([a.headers.get("content-type"), a.headers.get("cache-control")]).toEqual(["text/plain;charset=utf-8", "no-store"]);
    expect(await fetch(A.url + "/alive?x=1", { method: "DELETE" }).then(r => r.text())).toBe("ok");
    const n = await fetch(A.url + "/nope");
    expect(n.status).toBe(404);
    expect(await n.json()).toEqual({ error: "not found" });
    expect([n.headers.get("content-type"), n.headers.get("cache-control")]).toEqual(["application/json;charset=utf-8", "no-store"]);
    expect((await fetch(A.url + "/v1/sync")).status).toBe(404);
    expect((await fetch(A.url + "/v1/sync/", { method: "POST" })).status).toBe(404);
  });
  test("no CORS headers: web pages can't call it", async () => {
    const r = await fetch(A.url + "/v1/sync", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(r.status).toBe(404);
    expect([...r.headers.keys()].filter(k => k.startsWith("access-control"))).toEqual([]);
  });
  test("auth", async () => {
    expect((await fetch(A.url + "/v1/sync", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await sync(A.url, "short", {})).status).toBe(401);
    const t = tok();
    for (const h of ["bearer " + t, "Bearer " + t + "x", "Bearer  " + t, "Bearer " + t.slice(1) + "+", `Bearer ${t}, Bearer ${t}`])
      expect(await fetch(A.url + "/v1/sync", { method: "POST", headers: { authorization: h }, body: "{}" }).then(r => r.json())).toEqual({ error: "unauthorized" });
    const r = await sync(A.url, t, { since: 0 });
    expect(r).toEqual({ status: 403, body: { error: "unknown key" } });
  });

  const T = tok();
  test("create, then only one space by default", async () => {
    expect(await sync(A.url, T, { since: 0, create: true })).toEqual({ status: 200, body: { changes: [], seq: 0, more: false } });
    expect(await sync(A.url, T, { since: 0 })).toMatchObject({ status: 200 });
    expect(await sync(A.url, tok(), { since: 0, create: true })).toEqual({ status: 403, body: { error: "server full" } });
  });
  test("unknown key with a large body is refused unread", async () => {
    const r = await sync(A.url, tok(), { since: 0, create: true, pad: "x".repeat(100_000) });
    expect(r).toEqual({ status: 403, body: { error: "unknown key" } });
    const chunked = await raw(A.url, `POST /v1/sync HTTP/1.1\r\nHost: test\r\nConnection: close\r\nAuthorization: Bearer ${tok()}\r\nTransfer-Encoding: chunked\r\n\r\nf\r\n{"create":true}\r\n0\r\n\r\n`);
    expect([chunked.status, chunked.body]).toEqual([403, '{"error":"unknown key"}']);
  });
  test("over 16 MiB is refused before anything else, with an empty answer", async () => {
    for (const [path, auth] of [["/v1/sync", T], ["/v1/sync", ""], ["/alive", ""]]) {
      const r = await raw(A.url, `POST ${path} HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer ${auth}\r\nContent-Length: ${16 * 1024 * 1024 + 1}\r\n\r\n`);
      expect([r.status, r.body, header(r.head, "connection")]).toEqual([413, "", "close"]);
    }
  });
  test("paths are read as a URL parser reads them", async () => {
    for (const p of ["/x/../v1/sync", "/v1/./sync", "/v1/%2e/sync", "/v1\\sync", "/v1/sync?x#y"])
      expect((await raw(A.url, post(p, T, "{}"))).status).toBe(200);
    for (const p of ["/v1/%73ync", "//v1/sync", "/V1/sync", "/v1/sync/."])
      expect((await raw(A.url, post(p, T, "{}"))).body).toBe('{"error":"not found"}');
  });
  test("write, read, last write wins", async () => {
    let r = await sync(A.url, T, { since: Number.MAX_SAFE_INTEGER, changes: [{ id: id(1), t: 100, data: "a" }, { id: id(2), t: 100, data: "b" }] });
    expect(r.status).toBe(200);
    r = await sync(A.url, T, { since: 0 });
    expect(r.body).toEqual({ changes: [{ id: id(1), t: 100, seq: 1, data: "a" }, { id: id(2), t: 100, seq: 2, data: "b" }], seq: 2, more: false });
    await sync(A.url, T, { since: 0, changes: [{ id: id(1), t: 99, data: "old" }, { id: id(2), t: 100, data: "same" }, { id: id(1), t: 101, data: "new" }] });
    r = await sync(A.url, T, { since: 2 });
    expect(r.body).toEqual({ changes: [{ id: id(1), t: 101, seq: 3, data: "new" }], seq: 3, more: false });
  });
  test("a clock far in the future is capped", async () => {
    await sync(A.url, T, { since: 0, changes: [{ id: id("future"), t: Date.now() + 1e9, data: "f" }] });
    const r = await sync(A.url, T, { since: 3 });
    expect(r.body.changes[0].t).toBeLessThanOrEqual(Date.now() + 6000);
  });
  test("input validation", async () => {
    const bad = [
      { since: "0" }, { since: 1.5 }, { since: null }, { changes: {} }, { changes: [null] }, { changes: [[]] }, { changes: [{ id: "x", t: 1, data: "" }] },
      { changes: [{ id: id(9), t: "1", data: "" }] }, { changes: [{ id: id(9), t: 1, data: 5 }] }, { changes: [{ id: id(9), t: 1.5, data: "" }] },
      { changes: [{ id: "é".repeat(20), t: 1, data: "" }] }, { changes: [{ id: "x".repeat(65), t: 1, data: "" }] },
      { changes: [{ id: id(9), t: 1, data: "x".repeat(20_000) }] }, { changes: [{ id: id(9), t: 1, data: "😀".repeat(10_000) }] },
      { changes: Array.from({ length: 2001 }, (_, i) => ({ id: id(i), t: 1, data: "" })) },
    ];
    for (const b of bad) expect(await sync(A.url, T, b)).toEqual({ status: 400, body: { error: "bad request" } });
    for (const b of ["not json", "[]", "null", "", '{"since":0} x', '{"since":01}', '{"x":"\\q"}', '{"x":[[]}'])
      expect(await sync(A.url, T, b, true)).toEqual({ status: 400, body: { error: "bad request" } });
  });
  test("what JavaScript's JSON.parse accepts", async () => {
    const ok = { status: 200, body: { changes: [], seq: 4, more: false } };
    expect(await sync(A.url, T, new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from('{"since":4}')]), true)).toEqual(ok);   // byte order mark
    for (const b of ['  {"since":4.0e0,"wait":0}  ', '{"since":4,"x":1e400}', '{"since":2,"since":4}', '{"since":4,"changes":5,"changes":[]}',
      `{"since":4,"x":${"[".repeat(100_000)}${"]".repeat(100_000)}}`, '{"since":4,"__proto__":{"since":0}}'])
      expect(await sync(A.url, T, b, true)).toEqual(ok);
  });
  test("paging", async () => {
    const changes = Array.from({ length: 1500 }, (_, i) => ({ id: id("p" + i), t: 1, data: "d" }));
    for (let i = 0; i < changes.length; i += 300) await sync(A.url, T, { since: 0, changes: changes.slice(i, i + 300) });
    let r = await sync(A.url, T, { since: 0 });
    expect(r.body.changes.length).toBe(1000); expect(r.body.more).toBe(true);
    r = await sync(A.url, T, { since: r.body.seq });
    expect(r.body.more).toBe(false); expect(r.body.seq).toBe(1504);
  });
  test("long poll wakes up on a change", async () => {
    const t0 = Date.now();
    const waiting = sync(A.url, T, { since: 1504, wait: true });
    await Bun.sleep(300);
    await sync(A.url, T, { since: Number.MAX_SAFE_INTEGER, changes: [{ id: id("w"), t: Date.now(), data: "w" }] });
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.body.changes.map((c: any) => c.id)).toEqual([id("w")]);
  });
  test("since beyond the server's seq answers with the server's seq", async () => {
    const r = await sync(A.url, T, { since: 999_999 });
    expect(r.body).toEqual({ changes: [], seq: 1505, more: false });
  });
  test("a write that changes nothing does not wake a long poll", async () => {
    const t0 = Date.now(), w = { id: id("w"), t: 1, data: "older" };
    const waiting = sync(A.url, T, { since: 1505, wait: "yes" });   // wait counts by truthiness
    await Bun.sleep(300);
    await sync(A.url, T, { changes: [w] });
    await Bun.sleep(700);
    await sync(A.url, T, { changes: [{ id: id("w2"), t: 1, data: "w2" }] });
    const r = await waiting;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1000);
    expect(r.body).toEqual({ changes: [{ id: id("w2"), t: 1, seq: 1506, data: "w2" }], seq: 1506, more: false });
  });
  test("strings come back as written; an unpaired surrogate is stored as U+FFFD", async () => {
    const data = 'q"b\\s\u0001\n\u2028é😀';
    await sync(A.url, T, { changes: [{ id: id("s1"), t: 1, data }] });
    await sync(A.url, T, `{"changes":[{"id":"${id("s2")}","t":1,"data":"a\\ud800b"}]}`, true);
    const r = await fetch(A.url + "/v1/sync", { method: "POST", headers: { authorization: "Bearer " + T }, body: '{"since":1506}' }).then(r => r.text());
    expect(r).toBe(`{"changes":[{"id":"${id("s1")}","t":1,"seq":1507,"data":${JSON.stringify(data)}},{"id":"${id("s2")}","t":1,"seq":1508,"data":"a\ufffdb"}],"seq":1508,"more":false}`);
  });
  test("at most 64 long polls per space; a client that goes away frees its place", async () => {
    const polls = Array.from({ length: 64 }, () => new AbortController());
    const done = polls.map(a => sync(A.url, T, { since: 1508, wait: true }, false, { signal: a.signal }).catch(() => "aborted"));
    await Bun.sleep(500);
    let t0 = Date.now();
    expect((await sync(A.url, T, { since: 1508, wait: true })).body).toEqual({ changes: [], seq: 1508, more: false });
    expect(Date.now() - t0).toBeLessThan(1000);
    polls.forEach(a => a.abort()); await Promise.all(done); await Bun.sleep(300);
    t0 = Date.now();
    const waiting = sync(A.url, T, { since: 1508, wait: true });
    await Bun.sleep(800);
    await sync(A.url, T, { changes: [{ id: id("after"), t: 1, data: "x" }] });
    expect((await waiting).body.seq).toBe(1509);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(800);
  });
});

describe("server options", () => {
  test("startup line", async () => {
    for (const [n, want] of [["1", "(max 1 sync space)"], ["3", "(max 3 sync spaces)"]]) {
      const s = await start({ MAX_SPACES: n }, temp(), CMD, "pipe");
      const { value } = await (s.p.stdout as ReadableStream<Uint8Array>).getReader().read();
      expect(new TextDecoder().decode(value)).toBe(`cookie-sync on 127.0.0.1:${new URL(s.url).port} ${want}\n`);
    }
  });
  test("MAX_SPACES allows more sync spaces", async () => {
    const s = await start({ MAX_SPACES: "2" });
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).body).toEqual({ error: "server full" });
  });
  test("create counts by truthiness; a bad body is a bad request even for an unknown key", async () => {
    const s = await start({ MAX_SPACES: "10" });
    for (const c of ["yes", [], 1, {}]) expect((await sync(s.url, tok(), { create: c })).status).toBe(200);
    for (const c of [0, "", null, false]) expect((await sync(s.url, tok(), { create: c })).body).toEqual({ error: "unknown key" });
    expect(await sync(s.url, tok(), { create: true, since: "0" })).toEqual({ status: 400, body: { error: "bad request" } });
    const probe = JSON.stringify({ create: true, pad: "" }), p = (n: number) => JSON.stringify({ create: true, pad: "x".repeat(n - probe.length) });
    expect((await sync(s.url, tok(), p(4096), true)).status).toBe(200);
    expect((await sync(s.url, tok(), p(4097), true)).body).toEqual({ error: "unknown key" });
  });
  test("a negative since is taken as it is", async () => {
    const s = await start(), t = tok();
    await sync(s.url, t, { create: true });
    expect((await sync(s.url, t, { since: -5 })).body).toEqual({ changes: [], seq: -5, more: true });
  });
  test("MAX_ROWS caps records per space", async () => {
    const s = await start({ MAX_ROWS: "3" }), t = tok();
    const w = await sync(s.url, t, { create: true, changes: [1, 2, 3, 4].map(i => ({ id: id(i), t: 1, data: "d" })) });
    if (!process.env.SERVER_TS) expect(w.body.full).toBe(1);   // says how many new records it refused (servers after 1.2.0)
    expect((await sync(s.url, t, { since: 0 })).body.seq).toBe(3);
    expect((await sync(s.url, t, { changes: [{ id: id(1), t: 2, data: "upd" }] })).body.full).toBeUndefined();   // updates still work when full
    expect((await sync(s.url, t, { since: 3 })).body.changes[0].data).toBe("upd");
  });
  test("settings are read as the Bun server read them", async () => {
    const s = await start({ MAX_SPACES: "0x2", MAX_ROWS: "nope" });
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).body).toEqual({ error: "server full" });
  });
  test("opens a database written in the v1.0.0 schema", async () => {
    const dir = temp();
    const db = new Database(join(dir, "sync.db"), { create: true });
    db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS rec(space TEXT, id TEXT, t INTEGER, seq INTEGER, data TEXT, PRIMARY KEY(space,id));
CREATE INDEX IF NOT EXISTS rec_seq ON rec(space,seq);
CREATE TABLE IF NOT EXISTS space(id TEXT PRIMARY KEY, seq INTEGER NOT NULL);`);
    const t = tok(), space = spaceOf(t);
    db.run("INSERT INTO space VALUES(?,2)", [space]);
    db.run("INSERT INTO rec VALUES(?,?,?,?,?)", [space, id(1), 5, 1, "one"]);
    db.run("INSERT INTO rec VALUES(?,?,?,?,?)", [space, id(2), 6, 2, "two"]);
    db.close();
    const s = await start({}, dir);
    expect((await sync(s.url, t, { since: 0 })).body).toEqual({ changes: [{ id: id(1), t: 5, seq: 1, data: "one" }, { id: id(2), t: 6, seq: 2, data: "two" }], seq: 2, more: false });
    expect((await sync(s.url, tok(), { create: true })).body).toEqual({ error: "server full" });
    await sync(s.url, t, { changes: [{ id: id(3), t: 7, data: "three" }] });
    expect((await sync(s.url, t, { since: 2 })).body).toEqual({ changes: [{ id: id(3), t: 7, seq: 3, data: "three" }], seq: 3, more: false });
  });
  test("writes the same database file, which the Bun server of 1.2.0 continues, and back", async () => {
    const dir = temp(), t = tok();
    let s = await start({}, dir);
    await sync(s.url, t, { create: true, changes: [{ id: id(1), t: 5, data: "one" }, { id: id(2), t: 6, data: "two" }] });
    await stop(s.p);
    const db = new Database(join(dir, "sync.db"));
    expect(db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all()).toEqual([
      { type: "table", name: "rec", sql: "CREATE TABLE rec(space TEXT, id TEXT, t INTEGER, seq INTEGER, data TEXT, PRIMARY KEY(space,id))" },
      { type: "index", name: "rec_seq", sql: "CREATE INDEX rec_seq ON rec(space,seq)" },
      { type: "table", name: "space", sql: "CREATE TABLE space(id TEXT PRIMARY KEY, seq INTEGER NOT NULL)" },
      { type: "index", name: "sqlite_autoindex_rec_1", sql: null },
      { type: "index", name: "sqlite_autoindex_space_1", sql: null },
    ]);
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("SELECT * FROM space").all()).toEqual([{ id: spaceOf(t), seq: 2 }]);
    expect(db.query("SELECT space, id, t, seq, data, typeof(t) tt, typeof(seq) ts FROM rec ORDER BY seq").all()).toEqual([
      { space: spaceOf(t), id: id(1), t: 5, seq: 1, data: "one", tt: "integer", ts: "integer" },
      { space: spaceOf(t), id: id(2), t: 6, seq: 2, data: "two", tt: "integer", ts: "integer" },
    ]);
    db.close();
    if (!OLD) { console.log("SKIP the Bun server on this database (set OLD_SERVER, or fetch the v1.2.0 tag)"); return; }
    const o = await start({}, dir, serverCmd(OLD));
    expect((await sync(o.url, t, { since: 0 })).body.seq).toBe(2);
    await sync(o.url, t, { changes: [{ id: id(3), t: 7, data: "three" }] });
    expect((await sync(o.url, tok(), { create: true })).body).toEqual({ error: "server full" });
    await stop(o.p);
    s = await start({}, dir);
    expect((await sync(s.url, t, { since: 0 })).body).toEqual({ changes: [{ id: id(1), t: 5, seq: 1, data: "one" }, { id: id(2), t: 6, seq: 2, data: "two" }, { id: id(3), t: 7, seq: 3, data: "three" }], seq: 3, more: false });
  });
});
