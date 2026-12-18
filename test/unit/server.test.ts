import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SERVER = join(import.meta.dir, "../../server/server.ts");
const dirs: string[] = [], procs: Bun.Subprocess[] = [];
let port = 19400 + Math.floor(Math.random() * 400);

async function start(env: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), "cookie-sync-unit-"))) {
  dirs.push(dir);
  const p = Bun.spawn(["bun", SERVER], { env: { ...process.env, DATA_DIR: dir, PORT: String(++port), HOST: "127.0.0.1", ...env }, stdout: "ignore", stderr: "ignore" });
  procs.push(p);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { if (await fetch(url + "/alive").then(r => r.ok, () => false)) return { url, dir, p }; await Bun.sleep(50); }
  throw new Error("server did not start");
}
const tok = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const id = (n: number | string) => ("rec" + n).padEnd(43, "x");
const sync = (url: string, token: string, body: any, raw = false) =>
  fetch(url + "/v1/sync", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: raw ? body : JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) as any }));

let A: { url: string };
beforeAll(async () => { A = await start(); });
afterAll(() => { for (const p of procs) p.kill(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("server", () => {
  test("/alive and unknown routes", async () => {
    expect(await fetch(A.url + "/alive").then(r => r.text())).toBe("ok");
    expect((await fetch(A.url + "/nope")).status).toBe(404);
    expect((await fetch(A.url + "/v1/sync")).status).toBe(404);
  });
  test("no CORS headers: web pages can't call it", async () => {
    const r = await fetch(A.url + "/v1/sync", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
  test("auth", async () => {
    expect((await fetch(A.url + "/v1/sync", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await sync(A.url, "short", {})).status).toBe(401);
    const r = await sync(A.url, tok(), { since: 0 });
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
      { since: "0" }, { since: 1.5 }, { changes: {} }, { changes: [null] }, { changes: [{ id: "x", t: 1, data: "" }] },
      { changes: [{ id: id(9), t: "1", data: "" }] }, { changes: [{ id: id(9), t: 1, data: 5 }] },
      { changes: [{ id: id(9), t: 1, data: "x".repeat(20_000) }] },
      { changes: Array.from({ length: 2001 }, (_, i) => ({ id: id(i), t: 1, data: "" })) },
    ];
    for (const b of bad) expect(await sync(A.url, T, b)).toEqual({ status: 400, body: { error: "bad request" } });
    expect((await sync(A.url, T, "not json", true)).status).toBe(400);
    expect((await sync(A.url, T, "[]", true)).status).toBe(400);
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
});

describe("server options", () => {
  test("MAX_SPACES allows more sync spaces", async () => {
    const s = await start({ MAX_SPACES: "2" });
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).status).toBe(200);
    expect((await sync(s.url, tok(), { create: true })).body).toEqual({ error: "server full" });
  });
  test("MAX_ROWS caps records per space", async () => {
    const s = await start({ MAX_ROWS: "3" }), t = tok();
    const w = await sync(s.url, t, { create: true, changes: [1, 2, 3, 4].map(i => ({ id: id(i), t: 1, data: "d" })) });
    expect(w.body.full).toBe(1);   // says how many new records it refused
    expect((await sync(s.url, t, { since: 0 })).body.seq).toBe(3);
    expect((await sync(s.url, t, { changes: [{ id: id(1), t: 2, data: "upd" }] })).body.full).toBeUndefined();   // updates still work when full
    expect((await sync(s.url, t, { since: 3 })).body.changes[0].data).toBe("upd");
  });
  test("opens a database written in the v1.0.0 schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cookie-sync-unit-"));
    const db = new Database(join(dir, "sync.db"), { create: true });
    db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS rec(space TEXT, id TEXT, t INTEGER, seq INTEGER, data TEXT, PRIMARY KEY(space,id));
CREATE INDEX IF NOT EXISTS rec_seq ON rec(space,seq);
CREATE TABLE IF NOT EXISTS space(id TEXT PRIMARY KEY, seq INTEGER NOT NULL);`);
    const t = tok(), space = new Bun.CryptoHasher("sha256").update(t).digest("hex");
    db.run("INSERT INTO space VALUES(?,2)", [space]);
    db.run("INSERT INTO rec VALUES(?,?,?,?,?)", [space, id(1), 5, 1, "one"]);
    db.run("INSERT INTO rec VALUES(?,?,?,?,?)", [space, id(2), 6, 2, "two"]);
    db.close();
    const s = await start({}, dir);
    expect((await sync(s.url, t, { since: 0 })).body).toEqual({ changes: [{ id: id(1), t: 5, seq: 1, data: "one" }, { id: id(2), t: 6, seq: 2, data: "two" }], seq: 2, more: false });
    expect((await sync(s.url, tok(), { create: true })).body).toEqual({ error: "server full" });
  });
});
