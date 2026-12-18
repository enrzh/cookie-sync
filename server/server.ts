// Zero-knowledge sync store: it only ever sees opaque ids, timestamps and ciphertext.
// Single file, no dependencies: docker-compose mounts just this file into the official Bun image.
// The wire protocol and the SQLite schema are frozen (older clients and servers share them); add, don't change.
import { Database } from "bun:sqlite";

const int = (v: string | undefined, d: number) => { const n = Number(v ?? d); return Number.isSafeInteger(n) && n > 0 ? n : d; };
const DATA = process.env.DATA_DIR ?? "/data";
const PORT = int(process.env.PORT, 8080);
const HOST = process.env.HOST || "0.0.0.0";       // inside a container; restrict the published port in docker-compose
const MAX_SPACES = int(process.env.MAX_SPACES, 1);   // sync spaces (= sync codes) this server accepts; first come, first served
const MAX_ROWS = int(process.env.MAX_ROWS, 50_000);  // records per space
const WAIT_MS = 20_000, PAGE = 1000;
const MAX_CHANGES = 2_000;      // per request; clients send at most 300
const MAX_DATA = 20_000;        // characters per sealed record
const MAX_WAITERS = 64;         // concurrent long polls per space
const MAX_BODY = 16 * 1024 * 1024;

const db = new Database(`${DATA}/sync.db`, { create: true });
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS rec(space TEXT, id TEXT, t INTEGER, seq INTEGER, data TEXT, PRIMARY KEY(space,id));
CREATE INDEX IF NOT EXISTS rec_seq ON rec(space,seq);
CREATE TABLE IF NOT EXISTS space(id TEXT PRIMARY KEY, seq INTEGER NOT NULL);`);

const qSpace = db.query<{ seq: number }, [string]>("SELECT seq FROM space WHERE id=?");
const qCount = db.query<{ n: number }, []>("SELECT count(*) n FROM space");
const qRows = db.query("SELECT id,t,seq,data FROM rec WHERE space=? AND seq>? ORDER BY seq LIMIT ?");
const qHas = db.query<{ t: number }, [string, string]>("SELECT t FROM rec WHERE space=? AND id=?");
const qTotal = db.query<{ n: number }, [string]>("SELECT count(*) n FROM rec WHERE space=?");
const put = db.query("INSERT INTO rec VALUES(?,?,?,?,?) ON CONFLICT(space,id) DO UPDATE SET t=excluded.t,seq=excluded.seq,data=excluded.data");
const setSeq = db.query("UPDATE space SET seq=? WHERE id=?");
const addSpace = db.query("INSERT OR IGNORE INTO space VALUES(?,0)");

const waiters = new Map<string, Set<() => void>>();
const json = (o: unknown, status = 200) => Response.json(o, { status, headers: { "cache-control": "no-store" } });

type Change = { id: string; t: number; data: string };
const valid = (c: Change) =>
  !!c && typeof c === "object" && typeof c.id === "string" && /^[\w-]{20,64}$/.test(c.id) &&
  Number.isSafeInteger(c.t) && typeof c.data === "string" && c.data.length < MAX_DATA;

const write = db.transaction((space: string, changes: Change[]) => {
  let seq = qSpace.get(space)!.seq, total = qTotal.get(space)!.n, full = 0;
  const start = seq, cap = Date.now() + 5_000; // a fast clock must not win forever
  for (const c of changes) {
    const old = qHas.get(space, c.id), t = Math.min(c.t, cap);
    if (old ? old.t >= t : total >= MAX_ROWS) { if (!old) full++; continue; }
    if (!old) total++;
    put.run(space, c.id, t, ++seq, c.data);
  }
  if (seq !== start) setSeq.run(seq, space);
  return { changed: seq !== start, full };
});

// Creating a space and checking the limit must not interleave with another request doing the same.
const create = db.transaction((space: string) => {
  if (qSpace.get(space)) return true;
  if (qCount.get()!.n >= MAX_SPACES) return false;
  addSpace.run(space);
  return true;
});

const server = Bun.serve({
  port: PORT, hostname: HOST, idleTimeout: 60, maxRequestBodySize: MAX_BODY,
  development: false,
  error(e) { console.error(e); return json({ error: "server error" }, 500); },   // never send stack traces
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/alive") return new Response("ok", { headers: { "cache-control": "no-store" } });
    if (path !== "/v1/sync" || req.method !== "POST") return json({ error: "not found" }, 404);
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return json({ error: "unauthorized" }, 401);
    // The token is never compared: its SHA-256 is the row key, so lookups leak nothing useful about it.
    const space = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    const known = !!qSpace.get(space);
    // Unknown keys only ever send a tiny "create"/"join" probe: don't read large bodies for them.
    const len = req.headers.get("content-length");
    if (!known && (len === null || !(Number(len) <= 4096))) return json({ error: "unknown key" }, 403);

    const body = await req.json().catch(() => null) as any;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "bad request" }, 400);
    const { since = 0, changes = [], wait = false, create: wantCreate = false } = body;
    if (!Number.isSafeInteger(since) || !Array.isArray(changes) || changes.length > MAX_CHANGES || !changes.every(valid))
      return json({ error: "bad request" }, 400);

    if (!known) {
      if (!wantCreate) return json({ error: "unknown key" }, 403);
      if (!create(space)) return json({ error: "server full" }, 403);
    }
    // full: new records refused because the space holds MAX_ROWS (an added field; older clients ignore it)
    const w = changes.length ? write(space, changes) : { changed: false, full: 0 };
    if (w.changed) waiters.get(space)?.forEach(f => f());
    if (w.full) console.warn(`a sync space is full (MAX_ROWS=${MAX_ROWS}): ${w.full} new records refused`);

    if (wait && qSpace.get(space)!.seq <= since) {
      const set = waiters.get(space) ?? new Set<() => void>();
      waiters.set(space, set);
      if (set.size < MAX_WAITERS) await new Promise<void>(done => {   // over the limit: answer at once, the client polls again
        const end = () => { clearTimeout(timer); set.delete(end); if (!set.size) waiters.delete(space); done(); };
        const timer = setTimeout(end, WAIT_MS);
        set.add(end);
        req.signal.addEventListener("abort", end, { once: true });
      });
    }
    const rows = qRows.all(space, since, PAGE) as { seq: number }[];
    const seq = qSpace.get(space)!.seq;
    const last = rows.length ? rows[rows.length - 1].seq : Math.min(since, seq);
    return json({ changes: rows, seq: last, more: last < seq, ...(w.full ? { full: w.full } : {}) });
  },
});
console.log(`cookie-sync on ${HOST}:${server.port} (max ${MAX_SPACES} sync space${MAX_SPACES === 1 ? "" : "s"})`);
