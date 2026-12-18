// Randomized convergence / soak test: several real browsers share one sync code while random cookie changes, logins,
// races, bursts, mass clears, pauses, exclusions, restarts, outages and a late joiner happen. Then, after a quiet period,
// every browser must hold the same synced cookies as the server, and every change nobody raced must have survived.
//
//   bun run test:soak                    SEED=<n> to replay a run; OPS=<n> random operations (default 400);
//                                        MINUTES=<n> to stretch them over that long (default 5; the >2 min outage needs >= 4)
//   FIREFOX=none                         skip Firefox; SKEW_MS=-300000 runs the second Chrome with its clock that far off
//   MODE=bulk                            large first sync (BULK=3000 cookies), then TOMBS=20000 extra records
//   MODE=limits                          what a browser does when the server's MAX_ROWS is reached
// Uses ports 19100 to 19199 and a temporary directory, removed at the end (KEEP=1 keeps it).
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as L from "../extension/lib.js";
import { Browser, Firefox, Plug, env, firefoxBin, root, sleep, until } from "./browsers.ts";
import { firefoxManifest } from "../scripts/build-firefox.ts";
import { serverCmd } from "./server-cmd";

const SEED = Number(process.env.SEED ?? Math.floor(Math.random() * 2 ** 31));
const OPS = Number(process.env.OPS ?? 400), MINUTES = Number(process.env.MINUTES ?? 5), MODE = process.env.MODE ?? "soak";
const SKEW = Number(process.env.SKEW_MS ?? 0);
console.log(`SEED=${SEED} OPS=${OPS} MINUTES=${MINUTES} MODE=${MODE}${SKEW ? ` SKEW_MS=${SKEW}` : ""}`);
let s = SEED >>> 0;
const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (n: number) => Math.floor(rnd() * n), pickOne = <T>(a: T[]) => a[int(a.length)], chance = (p: number) => rnd() < p;

const tmp = env.tmp = realpathSync(mkdtempSync("/tmp/cookie-sync-soak-"));
const T0 = Date.now(), el = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(6) + "s";
const log = (...a: unknown[]) => console.log(el(), ...a);
let fails = 0;
const check = (name: string, ok: boolean, info: unknown = "") => { if (!ok) fails++; console.log(ok ? "PASS" : "FAIL", name, ok ? "" : typeof info === "string" ? info : JSON.stringify(info, null, 1).slice(0, 6000)); };

// --- server, one proxy per browser (to take a single browser offline), test site --------------------------------------
const SRV_PORT = 19100, SITE_PORT = 19101, DATA = join(tmp, "data"); mkdirSync(DATA);
// a snapshot of the extension, so editing it during a run changes nothing (EXT_DIR: test another copy, e.g. an older release)
const EXT = join(tmp, "ext"); cpSync(process.env.EXT_DIR ?? join(root, "extension"), EXT, { recursive: true });
const EXT_FF = join(tmp, "ext-firefox"); cpSync(EXT, EXT_FF, { recursive: true });
// the server: the Rust server (SERVER_BIN, or built with cargo), or SERVER_FILE=<server.ts of an older release>; also a snapshot
const SRC = serverCmd(process.env.SERVER_FILE), SERVER = [...SRC.slice(0, -1), join(tmp, SRC.at(-1)!.endsWith(".ts") ? "server.ts" : "server-bin")];
cpSync(SRC.at(-1)!, SERVER.at(-1)!);
writeFileSync(join(EXT_FF, "manifest.json"), JSON.stringify(firefoxManifest(JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"))), null, 2));
let srv: any = null;
async function serverUp(extra: Record<string, string> = {}) {
  srv = Bun.spawn(SERVER, { env: { ...process.env, DATA_DIR: DATA, PORT: String(SRV_PORT), HOST: "127.0.0.1", ...extra }, stdout: "ignore", stderr: "inherit" });
  env.procs.push(srv);
  if (!(await until(() => fetch(`http://127.0.0.1:${SRV_PORT}/alive`).then(r => r.ok, () => false), 8000))) throw new Error("server did not start");
}
async function serverDown() { srv.kill(); await srv.exited; srv = null; }
const sessions = new Set<string>();
let rotN = 0;
const site = Bun.serve({ port: SITE_PORT, hostname: "127.0.0.1", fetch(q) {
  const u = new URL(q.url), sid = /(?:^|; )sid=([\w-]+)/.exec(q.headers.get("cookie") ?? "")?.[1];
  const h = new Headers({ "content-type": "text/html" });
  if (u.pathname === "/login") { const id = crypto.randomUUID(); sessions.add(id); h.append("set-cookie", `sid=${id}; HttpOnly; Path=/; Max-Age=86400`); return new Response("in", { headers: h }); }
  if (u.pathname === "/logout") { sessions.delete(sid!); h.append("set-cookie", "sid=; Path=/; Max-Age=0"); return new Response("out", { headers: h }); }
  if (u.pathname === "/rotate") { h.append("set-cookie", `rot=r${++rotN}-${crypto.randomUUID()}; HttpOnly; Path=/; Max-Age=86400`); return new Response("rot", { headers: h }); }
  return new Response(sid && sessions.has(sid) ? "IN" : "OUT", { headers: h });
} });
const S = (h: string, p = "/") => `http://${h}:${SITE_PORT}${p}`;

// --- browsers ------------------------------------------------------------------------------------------------------------
type Br = {
  name: string; kind: "chrome" | "firefox"; b: any; plug: Plug; port: number; dir: string;
  paused: boolean; offline: boolean; online: number; excluded: Set<string>; joined: boolean; restarts: number[]; massCleared: Map<string, number>;
};
let nextPort = 19110, nextPlug = 19150;
const LOGIN_HOSTS = Array.from({ length: 6 }, (_, i) => `l${i}.test`), ROT = "rot.test";
const FF_HOSTS = [...LOGIN_HOSTS, ROT];
function skewedCopy() {   // the extension with Date.now shifted, as on a machine whose clock is off
  const d = join(tmp, "ext-skew"); cpSync(EXT, d, { recursive: true });
  writeFileSync(join(d, "skew.js"), `const n = Date.now; Date.now = () => n() + (${SKEW});\n`);
  writeFileSync(join(d, "background.js"), `import "./skew.js";\n` + readFileSync(join(d, "background.js"), "utf8"));
  return d;
}
async function launch(x: Br) {
  if (x.kind === "chrome") { x.b = new Browser(x.name, nextPort++, x.dir); await x.b.launch(); }
  else { x.b = new Firefox(x.name, nextPort++, x.dir, FF_HOSTS); await x.b.launch(); }
}
async function restart(x: Br) {
  log(`restart ${x.name}`);
  await x.b.close();
  if (x.kind === "chrome") { x.b = new Browser(x.name, nextPort++, x.dir); await x.b.launch(); }
  else { await x.b.launch(false); await x.b.install(); }
  x.restarts.push(Date.now());
}
const status = async (x: Br) => (await x.b.msg({ do: "status" })).ok;

// --- cookies ------------------------------------------------------------------------------------------------------------
// A cookie "spec" is one identity (domain, path, name, partition) with a fixed secure flag; values and the other
// attributes vary between writes.
type Spec = { key: string; site: string; host: string; hostOnly: boolean; path: string; name: string; secure: boolean; part?: string };
type Val = { value: string; httpOnly: boolean; sameSite: string; exp?: number };
const keyOf = (domain: string, path: string, name: string, part = "") => JSON.stringify([domain, path, name, part]);
const NS = 24, SITES = Array.from({ length: NS }, (_, i) => `s${i}.test`);
const NAMES = ["a", "tok", "ü-pref", "x y", "sid2", "Q\"q", "long"];
const specs: Spec[] = [];
for (const st of SITES) {
  const n = 3 + int(4), www = chance(0.4);
  for (let i = 0; i < n; i++) {
    const host = (www && chance(0.7) ? "www." : "") + st, hostOnly = chance(0.6), path = pickOne(["/", "/", "/", "/a", "/a/b"]);
    const name = pickOne(NAMES), domain = hostOnly ? host : "." + st;
    const sp: Spec = { key: keyOf(domain, path, name), site: st, host, hostOnly, path, name, secure: chance(0.4) };
    if (!specs.some(x => x.key === sp.key)) specs.push(sp);
  }
  // the same name on the host and on the parent domain, or on two paths: one record each, and deleting one must not delete the other
  if (chance(0.5)) for (const [hostOnly, path] of [[true, "/"], [false, "/"], [true, "/a"]] as const) {
    const sp: Spec = { key: keyOf(hostOnly ? st : "." + st, path, "twin"), site: st, host: st, hostOnly, path, name: "twin", secure: false };
    if (!specs.some(x => x.key === sp.key)) specs.push(sp);
  }
}
const PART_SITES = ["s1.test", "s2.test"];   // partitioned cookies: synced between the Chromes only
for (const st of PART_SITES) specs.push({ key: keyOf(st, "/", "chip", "https://top.test"), site: st, host: st, hostOnly: true, path: "/", name: "chip", secure: true, part: "https://top.test" });
const ODD = "abcXYZ019 -_.!~*'()üé漢字🙂\"\\,/:=?@[]{}|^`$&+%#<>";
function randValue(name: string) {
  if (name === "long" || chance(0.05)) return "L" + Array.from({ length: 4090 - name.length - 1 - 8 }, () => "abcdefghij"[int(10)]).join("") + String(Date.now() % 1e8).padStart(8, "0");
  const cp = [...ODD]; return Array.from({ length: 1 + int(40) }, () => cp[int(cp.length)]).join("").trim() || "v";
}
function randVal(sp: Spec): Val {
  const sameSite = sp.secure ? pickOne(["lax", "strict", "no_restriction", "unspecified"]) : pickOne(["lax", "strict", "unspecified"]);
  const r = rnd(), now = Date.now() / 1000;
  const exp = r < 0.25 ? undefined : r < 0.35 ? Math.round(now + 20 + int(70)) : Math.round(now + 86400 * (1 + int(30)));
  return { value: randValue(sp.name), httpOnly: chance(0.5), sameSite: sp.part ? "no_restriction" : sameSite, exp };
}
const setArgs = (sp: Spec, v: Val | null) => {
  const o: any = { url: `${sp.secure ? "https" : "http"}://${sp.host}${sp.path}`, name: sp.name, path: sp.path, secure: sp.secure,
    value: v ? v.value : "", httpOnly: v ? v.httpOnly : false, sameSite: v ? v.sameSite : "lax" };
  if (!sp.hostOnly) o.domain = sp.site;
  if (sp.part) o.partitionKey = { topLevelSite: sp.part };
  if (!v) o.expirationDate = 1; else if (v.exp) o.expirationDate = v.exp;
  return o;
};
const forBrowser = (x: Br, sp: Spec) => !(sp.part && x.kind === "firefox");

// --- model: what each cookie should end up as, as far as anything can be said -------------------------------------------
type Op = { at: number; end: number; br: string; val: Val | null; clean: boolean; why?: string };
const ops = new Map<string, Op[]>();
const dirty = new Map<string, string>();   // key -> why its final value can't be predicted (only convergence is checked)
const keySite = new Map<string, string>();
for (const sp of specs) keySite.set(sp.key, sp.site);
let outage: [number, number][] = [];   // server unreachable for everyone
function record(key: string, site: string, x: Br, at: number, val: Val | null) {
  keySite.set(key, site);
  const end = Date.now(), l = ops.get(key) ?? [];
  let why = "";
  if (x.paused) why = "paused";
  else if (x.offline) why = "offline >2 min";
  else if (Date.now() - x.online < 45_000) why = "catching up after being offline";
  else if (x.excluded.has(site)) why = "excluded";
  else if (!x.joined) why = "before joining";
  else if (outage.some(([a, b]) => at >= a && at <= b + 5000)) why = "server down";
  const prev = l.at(-1);
  if (prev && at - prev.end < 2500 && prev.br !== x.name) why ||= "raced";
  l.push({ at, end, br: x.name, val, clean: !why, why });
  ops.set(key, l);
}

async function doSet(x: Br, sp: Spec, v: Val | null) {
  const at = Date.now(), args = setArgs(sp, v);
  // a deletion of a cookie this browser doesn't have changes nothing, so it is no operation for the model either
  const r = await x.b.js(`(async () => { const o = ${JSON.stringify(args)};
    const had = (await chrome.cookies.getAll({ name: o.name, ...(o.partitionKey ? { partitionKey: o.partitionKey } : {}) })).some(c => c.domain === ${JSON.stringify(sp.hostOnly ? sp.host : "." + sp.site)} && c.path === o.path);
    if (o.expirationDate === 1 && !had) return 2;
    return chrome.cookies.set(o).then(c => c ? 1 : 0, e => "ERR " + e.message); })()`);
  if (r === 2) return true;
  if (r === 1 || (r === 0 && !v)) record(sp.key, sp.site, x, at, v);   // Chrome answers null for a cookie set as expired
  else { refused.push({ br: x.name, sp: sp.key, r, v: v && { ...v, value: v.value.slice(0, 40) } }); return false; }
  return true;
}
const refused: any[] = [], runErrors: string[] = [], harness: string[] = [];
let kills = 0;

// --- the run ------------------------------------------------------------------------------------------------------------
const all: Br[] = [];
const mk = (name: string, kind: "chrome" | "firefox", dir: string): Br =>
  ({ name, kind, b: null, plug: new Plug(nextPlug++, `http://127.0.0.1:${SRV_PORT}`), port: 0, dir, paused: false, offline: false, online: 0, excluded: new Set(), joined: false, restarts: [], massCleared: new Map() });
let code = "", key = "";
const box = async () => L.box(key);
async function api(body: any) {
  const B = await box();
  const r = await fetch(`http://127.0.0.1:${SRV_PORT}/v1/sync`, { method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + B.token, "content-type": "application/json" } });
  return r.json() as any;
}
async function serverState() {
  const B = await box(); const rows: any[] = []; let since = 0, r: any;
  do { r = await api({ since }); rows.push(...r.changes); since = r.seq; } while (r.more);
  const recs = await Promise.all(rows.map(async (x: any) => ({ id: x.id, t: x.t, seq: x.seq, ...(await B.open(x.id, x.data)) })));
  return { rows, recs, seq: since };
}

try {
  if (MODE === "bulk") await bulk();
  else if (MODE === "limits") await limits();
  else await soak();
} catch (e) { fails++; console.error(e); }
finally {
  for (const p of env.procs) p.kill();
  site.stop(true); for (const x of all) x.plug.srv?.stop(true);
  await sleep(800);
  if (process.env.KEEP) console.log("kept", tmp); else rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `${fails} FAILED (SEED=${SEED})` : `ALL PASSED (SEED=${SEED})`); process.exit(fails ? 1 : 0);

async function join_(x: Br) {
  const r = await x.b.msg({ do: "join", code: `${x.plug.url}#${key}` });
  if (!r.ok?.joined) throw new Error(`${x.name} could not join: ${JSON.stringify(r)}`);
  x.joined = true;
}

async function soak() {
  await serverUp();
  const a = mk("a", "chrome", EXT); all.push(a);
  const b = mk("b", "chrome", SKEW ? skewedCopy() : EXT); all.push(b);
  const f = firefoxBin ? mk("f", "firefox", EXT_FF) : null; if (f) all.push(f); else console.log("SKIP Firefox (not installed)");
  await Promise.all(all.map(launch));
  const members = () => all.filter(x => x.joined);

  // everyone starts with a few cookies of their own, some on the same sites
  for (const x of all) for (let i = 0; i < 12; i++) { const sp = pickOne(specs.filter(s => forBrowser(x, s))); await doSet(x, sp, randVal(sp)); }
  const c = await a.b.msg({ do: "create", server: a.plug.url }); if (!c.ok?.joined) throw new Error("create failed " + JSON.stringify(c));
  a.joined = true; code = (await a.b.msg({ do: "code" })).ok; key = L.parseCode(code).key;
  for (const x of all.slice(1)) await join_(x);
  // joining takes whole sites from one side: what the joiners had on shared sites is not predictable from here
  for (const k of ops.keys()) dirty.set(k, "initial join");
  log("all joined");

  const late = mk("late", "chrome", EXT);
  const dur = MINUTES * 60_000, gap = dur / OPS;
  const events: [number, string][] = ([[0.10, "pause"], [0.18, "resume"], [0.15, "exclude"], [0.40, "unexclude"], [0.25, "restart"], [0.30, "offline"],
    [0.45, "late"], [0.22, "server-restart"], [0.62, "mass-clear"], [0.70, "restart-firefox"], [0.78, "race-burst"], [0.85, "bulk-delete"]] as [number, string][]);
  if (MINUTES >= 8) events.push([0.5, "server-outage"]);
  events.sort((x, y) => x[0] - y[0]);
  let pausedBr: Br | null = null, exclBr: Br | null = null, exclSite = "";
  const bg: Promise<unknown>[] = [];
  const burstSites = ["b0.test", "b1.test", "b2.test"];
  const burstSpecs = burstSites.flatMap(st => Array.from({ length: 90 }, (_, i) => ({ key: keyOf(st, "/", "k" + i), site: st, host: st, hostOnly: true, path: "/", name: "k" + i, secure: false } as Spec)));

  for (let i = 0; i < OPS || Date.now() - T0 < dur; i++) {
    const frac = (Date.now() - T0) / dur;
    while (events.length && events[0][0] <= frac) {
      const [, ev] = events.shift()!;
      if (ev === "pause") { pausedBr = pickOne(members()); await pausedBr.b.msg({ do: "pause", on: true }); pausedBr.paused = true; log(`pause ${pausedBr.name}`); }
      if (ev === "resume" && pausedBr) { pausedBr.paused = false; pausedBr.restarts.push(Date.now()); await pausedBr.b.msg({ do: "pause", on: false }); log(`resume ${pausedBr.name}`); }
      if (ev === "exclude") {
        exclBr = pickOne(members()); exclSite = pickOne(SITES);
        const st = await status(exclBr); await exclBr.b.msg({ do: "exclude", list: [...st.exclude, exclSite] }); exclBr.excluded.add(exclSite); log(`exclude ${exclSite} in ${exclBr.name}`);
      }
      if (ev === "unexclude" && exclBr) {
        const st = await status(exclBr); exclBr.excluded.delete(exclSite);
        await exclBr.b.msg({ do: "exclude", list: st.exclude.filter((x: string) => x !== exclSite) });
        exclBr.restarts.push(Date.now());   // re-including a site runs the start-up reconcile
        log(`un-exclude ${exclSite} in ${exclBr.name}`);
      }
      if (ev === "restart") { const c = members().filter(x => x.kind === "chrome" && !x.paused && !x.offline); if (c.length) await restart(pickOne(c)); }
      if (ev === "restart-firefox" && f) await restart(f);
      if (ev === "offline") {
        const x = pickOne(members().filter(x => !x.paused)); x.offline = true; x.plug.down(); log(`offline ${x.name} for 130 s`);
        bg.push(sleep(130_000).then(() => { x.plug.up(); x.offline = false; x.online = Date.now(); log(`online ${x.name}`); }));
      }
      if (ev === "server-restart" && srv) { log("server restart"); const t = Date.now(); await serverDown(); await sleep(1500); await serverUp(); outage.push([t, Date.now()]); }
      if (ev === "server-outage") {
        log("server down for 130 s"); const t = Date.now(); await serverDown();
        bg.push(sleep(130_000).then(async () => { await serverUp(); outage.push([t, Date.now()]); log("server up"); }));
        outage.push([t, t + 140_000]);
      }
      if (ev === "late") {   // a browser with its own cookies joins half way
        all.push(late); await launch(late);
        for (let j = 0; j < 10; j++) { const sp = pickOne(specs); await doSet(late, sp, randVal(sp)); }
        await late.b.go(S(pickOne(LOGIN_HOSTS), "/login"));
        await join_(late);
        for (const [k] of ops) if (ops.get(k)!.some(o => o.br === "late")) dirty.set(k, "late joiner's own cookie");
        for (const [k, st] of keySite) if ([...ops.entries()].some(([k2, l]) => keySite.get(k2) === st && l.some(o => o.br === "late"))) dirty.set(k, dirty.get(k) ?? "site the late joiner had");
        log("late joined");
      }
      if (ev === "mass-clear") {   // "clear browsing data" for 6 sites in one browser: the others must keep theirs
        const cand = members().filter(x => !x.paused && !x.offline && x.kind === "chrome"); if (!cand.length) continue; const x = pickOne(cand), sites = SITES.slice(0, 0).concat([...SITES].sort(() => rnd() - 0.5).slice(0, 6));
        const n = await x.b.js(`chrome.cookies.getAll({partitionKey:{}}).then(l => Promise.all(l.filter(c => ${JSON.stringify(sites)}.some(s => c.domain.replace(/^\\./, "") === s || c.domain.endsWith("." + s))).map(c => chrome.cookies.remove({ url: (c.secure ? "https://" : "http://") + c.domain.replace(/^\\./, "") + c.path, name: c.name, ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}) }))).then(r => r.length))`);
        for (const st of sites) x.massCleared.set(st, Date.now());
        log(`mass clear of ${n} cookies on ${sites.join(",")} in ${x.name}`);
      }
      if (ev === "race-burst") {   // hundreds of changes in one go, on three sites, from two browsers at once
        const xs = members().filter(x => !x.paused && !x.offline).slice(0, 2);
        const at = Date.now();
        await Promise.all(xs.map((x, j) => x.b.js(`Promise.all(${JSON.stringify(burstSpecs.map(sp => setArgs(sp, { value: x.name + "-" + sp.name, httpOnly: j === 0, sameSite: "lax", exp: Math.round(Date.now() / 1000 + 86400) })))}.map(o => chrome.cookies.set(o))).then(r => r.length)`)));
        for (const sp of burstSpecs) { keySite.set(sp.key, sp.site); dirty.set(sp.key, "burst from two browsers at once"); }
        log(`burst: ${burstSpecs.length} cookies from ${xs.map(x => x.name)} at once (${Date.now() - at} ms)`);
      }
      if (ev === "bulk-delete") {   // and later, all of them deleted in one browser: 3 sites, under the mass-clear threshold
        const cand = members().filter(x => !x.paused && !x.offline && Date.now() - x.online > 45_000); if (!cand.length) continue;
        const x = pickOne(cand), at = Date.now();
        const had: string[] = await x.b.js(`Promise.all(${JSON.stringify(burstSpecs.map(sp => setArgs(sp, null)))}.map(async o => { const l = await chrome.cookies.getAll({ url: o.url, name: o.name }); await chrome.cookies.set(o); return l.some(c => c.domain === new URL(o.url).hostname && c.path === o.path) ? o.url + "|" + o.name : null; }))`);
        for (const sp of burstSpecs) if (had.includes(`http://${sp.host}${sp.path}|${sp.name}`)) { dirty.delete(sp.key); record(sp.key, sp.site, x, at, null); }
        log(`bulk delete of ${had.filter(Boolean).length} cookies in ${x.name}`);
      }
    }

    const x = pickOne(all.filter(y => y.b));
    const r = rnd();
    try { await Promise.race([(async () => {   // a browser that stops answering must not hang the run
    if (r < 0.50) { const sp = pickOne(specs.filter(s => forBrowser(x, s))); await doSet(x, sp, randVal(sp)); }
    else if (r < 0.68) { const sp = pickOne(specs.filter(s => forBrowser(x, s))); await doSet(x, sp, null); }
    else if (r < 0.78) {   // log in or out through the site itself
      const h = pickOne(LOGIN_HOSTS), out = chance(0.4), at = Date.now();
      await x.b.go(S(h, out ? "/logout" : "/login"));
      const ck = (await x.b.get("sid")).find((c: any) => c.domain === h);
      record(keyOf(h, "/", "sid"), h, x, at, ck ? { value: ck.value, httpOnly: true, sameSite: ck.sameSite, exp: ck.expirationDate } : null);
    } else if (r < 0.86) {   // the same cookie changed in two browsers within the same second
      const ys = all.filter(y => y.b && y !== x), y = ys.length ? pickOne(ys) : x;
      const sp = pickOne(specs.filter(s => forBrowser(x, s) && forBrowser(y, s)));
      await Promise.all([doSet(x, sp, randVal(sp)), doSet(y, sp, randVal(sp))]);
      dirty.set(sp.key, "same second in two browsers");
    } else if (r < 0.92) {   // a site that rotates its session cookie on every request
      const n = 1 + int(4);
      for (let j = 0; j < n; j++) await x.b.go(S(ROT, "/rotate"));
      keySite.set(keyOf(ROT, "/", "rot"), ROT); dirty.set(keyOf(ROT, "/", "rot"), "rotating");
      const ys = all.filter(z => z.b && z !== x);
      if (ys.length && chance(0.3)) { const y = pickOne(ys); await Promise.all([x.b.go(S(ROT, "/rotate")), y.b.go(S(ROT, "/rotate"))]); }
    } else {   // a short-lived cookie that runs out during the run
      const sp = pickOne(specs.filter(s => forBrowser(x, s))); const v = randVal(sp); v.exp = Math.round(Date.now() / 1000 + 5 + int(20)); await doSet(x, sp, v);
    }
    })(), sleep(60_000).then(() => { throw new Error("op timed out after 60 s"); })]);
    } catch (e) { harness.push(`${el()} ${x.name}: ${String(e).slice(0, 120)}`); log("harness error (op skipped):", String(e).slice(0, 120)); }
    // Chrome stops an extension's service worker whenever it likes; here sometimes right after a change
    if (x.kind === "chrome" && x.b && chance(0.05)) {
      const wait = int(1500); await sleep(wait);
      await x.b.cmd("ServiceWorker.stopAllWorkers", {}, x.b.page).catch(() => {});
      const at = Date.now(); kills++;
      // a change whose event the stopped worker had not stored yet is lost: that is the risk measured here, so such
      // changes are only held to converging, not to surviving
      for (const l of ops.values()) for (const o of l) if (o.br === x.name && o.end > at - 1000 && o.clean) { o.clean = false; o.why = "worker stopped right after"; }
    }
    if (i % 25 === 0) {
      const st = await Promise.all(all.filter(y => y.b).map(async y => [y.name, await status(y).catch(e => ({ error: "status failed " + e }))] as const));
      const errs = st.filter(([n, z]) => z.error && !all.find(y => y.name === n)!.offline && !(Date.now() - (all.find(y => y.name === n)!.online ?? 0) < 40_000) && !outage.some(([p, q]) => Date.now() >= p && Date.now() <= q + 40_000));
      if (errs.length) { runErrors.push(...errs.map(([n, z]) => `${el()} ${n}: ${z.error}`)); log("errors:", JSON.stringify(errs.map(([n, z]) => [n, z.error]))); }
      log(`op ${i}`, st.map(([n, z]) => `${n}:pending=${z.pending},known=${z.count}${z.error ? ",ERR" : ""}`).join(" "));
    }
    await sleep(gap * (0.5 + rnd()));
  }
  log(`waiting for background events (${kills} service worker stops so far)`); await Promise.all(bg);
  if (pausedBr?.paused) { pausedBr.paused = false; await pausedBr.b.msg({ do: "pause", on: false }); }
  await verify();
}

async function verify() {
  log("quiet period");
  const members = all.filter(x => x.joined);
  const settled = await until(async () => {
    const st = await Promise.all(members.map(status));
    return st.every(z => !z.pending && !z.error);
  }, 240_000);
  await sleep(40_000);   // past at least one alarm, so a browser whose worker was stopped polls again
  const st = await Promise.all(members.map(status));
  check("every browser settles: nothing pending, no error", settled && st.every(z => !z.pending && !z.error), st.map((z, i) => ({ br: members[i].name, pending: z.pending, error: z.error, note: z.note })));
  check("no errors while the server was reachable", !runErrors.length, runErrors);
  check("test harness: at most a few browser-automation hiccups", harness.length <= 3, harness);
  if (refused.length) log(`${refused.length} writes refused by the browser itself, e.g.`, JSON.stringify(refused.slice(0, 3)));
  // cleared while the server was down: back online after more than 2 minutes, the others' copies of sites they changed
  // meanwhile are taken (README: coming back online), which can restore the cleared cookies before the guard sees them
  const quiet = (x: any) => [...x.massCleared.values()].some((at: number) => outage.some(([p, q]) => at >= p && at <= q));
  const notes = members.map((x, i) => [x.name, st[i].note, x.massCleared.size > 0, quiet(x)] as const);
  check("a mass-clear note only where cookies of many sites were cleared", notes.every(([, n, m, q]) => !!n === m || (m && q)), notes);

  // echo loop: when idle, nobody writes
  const s1 = (await api({ since: Number.MAX_SAFE_INTEGER })).seq; await sleep(15_000); const s2 = (await api({ since: Number.MAX_SAFE_INTEGER })).seq;
  check("no echo loop: server sequence stands still when idle", s1 === s2, [s1, s2]);

  const { recs, rows } = await serverState();
  const now = Date.now() / 1000;
  const srvMap = new Map<string, any>();
  for (const r of recs) { const c = r.c ?? r.d; srvMap.set(keyOf(c.domain, c.path, c.name, c.partitionKey?.topLevelSite ?? ""), r); }
  const tomb = recs.filter(r => !r.c).length;
  log(`server: ${rows.length} records (${tomb} deletions), ${ops.size} cookie identities touched`);
  check("server row count is sane (one record per cookie identity ever synced)", rows.length <= ops.size + 50 && rows.length === srvMap.size, [rows.length, ops.size, srvMap.size]);

  // plaintext: no site names, cookie names or values on the server
  const raw = readdirSync(DATA).filter(x => x.startsWith("sync.db")).map(x => readFileSync(join(DATA, x)).toString("latin1")).join("");
  const values = [...ops.values()].flat().map(o => o.val?.value).filter((v): v is string => !!v && v.length >= 12 && /^[\x20-\x7e]+$/.test(v)).slice(0, 300);
  // Stored data is base64url text, so short words like "twin" turn up in it by chance (about 1 run in 6 matched one):
  // only a whole word counts, not one inside a run of base64 letters. "." never occurs in base64url.
  const pm = /\.test|(?<![A-Za-z0-9_-])(?:twin|sid2|rotate)(?![A-Za-z0-9_-])/.exec(raw), pv = values.find(v => raw.includes(v));
  const at = pm ? pm.index : pv ? raw.indexOf(pv) : -1;
  check("server data has no plaintext (site names, cookie names, values)", at < 0,
    { match: pm?.[0] ?? pv, context: JSON.stringify(raw.slice(Math.max(0, at - 80), at + 80)) });

  // each browser against the server
  const fmt = (c: any) => c && { v: String(c.value).slice(0, 30) + (c.value.length > 30 ? `…(${c.value.length})` : ""), ho: c.hostOnly, s: c.secure, h: c.httpOnly, ss: c.sameSite, e: c.expirationDate && Math.round(c.expirationDate) };
  const same = (x: any, y: any) => x.value === y.value && x.hostOnly === y.hostOnly && x.secure === y.secure && x.httpOnly === y.httpOnly && x.sameSite === y.sameSite &&
    !x.expirationDate === !y.expirationDate && Math.abs((x.expirationDate ?? 0) - (y.expirationDate ?? 0)) < 2;
  const problems: any[] = [], excused: Record<string, number> = {};
  const excuse = (why: string) => { excused[why] = (excused[why] ?? 0) + 1; };
  const B = await box();
  for (const x of members) {
    const exclude = (await status(x)).exclude as string[];
    const mine = new Map<string, any>();
    const list = await x.b.js(x.kind === "chrome" ? "chrome.cookies.getAll({partitionKey:{}})" : "chrome.cookies.getAll({})");
    for (const c of list) if (/\.test$/.test(c.domain) && L.skipName(c.name) === false && !L.excluded(c.domain, exclude) && !(x.kind === "firefox" && L.firefoxLocal(c)))
      mine.set(keyOf(c.domain, c.path, c.name, c.partitionKey?.topLevelSite ?? ""), c);
    const keys = new Set([...mine.keys(), ...[...srvMap].filter(([, r]) => r.c).map(([k]) => k)]);
    for (const k of keys) {
      const r = srvMap.get(k), want = r?.c && (!r.c.expirationDate || r.c.expirationDate > now + 1) ? r.c : null, have = mine.get(k) ?? null;
      if (want && L.excluded(want.domain, exclude)) continue;
      if (want && x.kind === "firefox" && L.firefoxLocal(want)) continue;
      if (want && have && same(want, have)) continue;
      if (!want && !have) continue;
      const st = keySite.get(k) ?? L.site(JSON.parse(k)[0]);
      // documented exceptions
      if (want && !have && !want.expirationDate && x.restarts.some(t => t > (r.t ?? 0) - 5000)) { excuse("session cookie gone after a restart"); continue; }
      if (want && !have && x.massCleared.has(L.site(want.domain)) && r.t < x.massCleared.get(L.site(want.domain))!) { excuse("cleared in this browser (mass-clear guard)"); continue; }
      if (!want && have && have.expirationDate && have.expirationDate < now + 3) { excuse("expiring right now"); continue; }
      // a browser refuses a non-Secure cookie while it has a Secure one of that name over it ("leave secure cookies alone")
      if (want && !have && !want.secure && list.some((c: any) => c.name === want.name && c.secure && L.site(c.domain) === L.site(want.domain) && (want.path.startsWith(c.path) || c.path.startsWith(want.path)))) { excuse("refused next to a Secure namesake"); continue; }
      const [dom, path, name, top] = JSON.parse(k), id = await B.id({ domain: dom, path, name, ...(top ? { partitionKey: { topLevelSite: top, hasCrossSiteAncestor: false } } : {}) });
      const kn = (await x.b.store("known")).known?.[id], pe = (await x.b.store("pending")).pending?.[id];
      const diag = { known: !kn ? "none" : kn.h === "x" ? "deleted" : r?.c && kn.h === await B.hash(r.c) ? "= server" : have && kn.h === await B.hash(have) ? "= browser" : "other", pending: pe ? (pe.c ? "set" : "del") : "none" };
      // Chrome refuses to change (not to remove) a non-Secure cookie while a Secure one of that name covers it. The
      // extension then does not record the server's version as taken (known is not "= server"), nothing pending, and tries again later.
      const w = want ?? r?.c;   // also a change that has expired since
      if (w && !w.secure && x.kind === "chrome" && diag.known !== "= server" && diag.pending === "none" && specs.some(s => s.secure && s.name === w.name && s.site === L.site(w.domain))) { excuse("refused next to a Secure namesake earlier; older value kept"); continue; }
      problems.push({ br: x.name, key: k, site: st, server: r ? (r.c ? (want ? fmt(r.c) : "expired " + fmt(r.c).v) : "deleted") : "no record", browser: fmt(have), diag, t: r?.t && ((r.t - T0) / 1000).toFixed(1),
        ops: (ops.get(k) ?? []).slice(-4).map(o => `${o.br}@${((o.at - T0) / 1000).toFixed(1)}${o.val ? "=" + o.val.value.slice(0, 12) : " del"}${o.why ? " (" + o.why + ")" : ""}`) });
    }
  }
  log("excused differences:", JSON.stringify(excused));
  check("every browser holds exactly the server's synced cookies", !problems.length, problems.slice(0, 25));

  // lost updates: a change nobody raced must be what everyone ends up with
  const lost: any[] = [], lostToKill: any[] = [];
  for (const [k, l] of ops) {
    if (dirty.has(k)) continue;
    const last = l.at(-1)!, killed = last.why === "worker stopped right after"; if (!last.clean && !killed) continue;
    const r = srvMap.get(k), got = r?.c && (!r.c.expirationDate || r.c.expirationDate > now + 1) ? r.c.value : null;
    const want = last.val && (!last.val.exp || last.val.exp > now + 1) ? last.val.value : null;
    if (got === want) continue;
    if (!want && !got) continue;
    (killed ? lostToKill : lost).push({ key: k, want: want?.slice(0, 20) ?? null, server: got?.slice(0, 20) ?? (r ? (r.c ? "expired" : "deleted") : "no record"),
      ops: l.slice(-4).map(o => `${o.br}@${((o.at - T0) / 1000).toFixed(1)}${o.val ? "=" + o.val.value.slice(0, 12) : " del"}${o.why ? " (" + o.why + ")" : ""}`) });
  }
  const unclean = [...ops.values()].filter(l => !l.at(-1)!.clean).length;
  log(`model: ${ops.size} identities, ${dirty.size} raced/unpredictable, ${unclean} last changed while offline/paused/excluded`);
  check("no lost updates: the last change to each cookie wins everywhere", !lost.length, lost.slice(0, 25));
  const atKill = [...ops.values()].filter(l => l.at(-1)!.why === "worker stopped right after").length;
  log(`changes made just before a service worker stop: ${atKill}, of those lost: ${lostToKill.length}`, lostToKill.length ? JSON.stringify(lostToKill.slice(0, 5)) : "");
}

// --- large first sync, many tombstones ---------------------------------------------------------------------------------
async function bulk() {
  const N = Number(process.env.BULK ?? 3000), TOMBS = Number(process.env.TOMBS ?? 20000);
  await serverUp();
  const a = mk("a", "chrome", EXT), b = mk("b", "chrome", EXT); all.push(a, b);
  await Promise.all([launch(a), launch(b)]);
  // Chrome keeps at most 180 cookies per site (d0.bulk.test and d1.bulk.test are one site) and about 3300 in all
  const per = 150, exp = Math.round(Date.now() / 1000 + 86400 * 30);
  const list = Array.from({ length: N }, (_, i) => ({ url: `http://d${Math.floor(i / per)}-bulk.test/`, name: "c" + i, value: (i % 50 ? "v" : "V".repeat(3500)) + i, expirationDate: exp }));
  await a.b.js(`Promise.all(${JSON.stringify(list)}.map(o => chrome.cookies.set(o))).then(r => r.length)`);
  const have = await a.b.js(`chrome.cookies.getAll({}).then(l => l.filter(c => c.domain.endsWith("bulk.test")).length)`);
  log(`a has ${have} cookies`);
  let t = Date.now();
  const c = await a.b.msg({ do: "create", server: a.plug.url }); a.joined = true;
  code = (await a.b.msg({ do: "code" })).ok; key = L.parseCode(code).key;
  check("create with many cookies works", !!c.ok?.joined, c);
  await until(async () => (await status(a)).pending === 0, 600_000);
  const up = Date.now() - t; log(`upload of ${have} cookies took ${up} ms; storage ${await a.b.js("chrome.storage.local.getBytesInUse(null)")} bytes`);
  t = Date.now(); await join_(b); const jt = Date.now() - t;
  const got = await b.b.js(`chrome.cookies.getAll({}).then(l => l.filter(c => c.domain.endsWith("bulk.test")).length)`);
  log(`join took ${jt} ms`); check(`joining browser gets all ${have} cookies`, got === have, [got, have]);
  t = Date.now(); const ok1 = await until(async () => { const s = await status(b); return s.pending === 0 && !s.error; }, 600_000); log(`joiner settled after ${Date.now() - t} ms more`);
  t = Date.now(); await a.b.set({ url: "http://live.bulk.test/", name: "live", value: "1", expirationDate: exp });
  const ok2 = await until(async () => (await b.b.get("live")).length === 1, 60_000); const lat = Date.now() - t;
  check("a change still arrives quickly with a big state", ok1 && ok2 && lat < 10_000, lat); log(`latency ${lat} ms`);

  // a browser start with that many synced cookies: how long until a change gets through again
  t = Date.now(); await restart(b);
  await b.b.msg({ do: "status" }); const tr = Date.now();
  await a.b.set({ url: "http://live.bulk.test/", name: "live", value: "r", expirationDate: exp });
  const ok5 = await until(async () => (await b.b.get("live"))[0]?.value === "r", 120_000);
  log(`restart of b: change arrived ${Date.now() - tr} ms after the restart (relaunch took ${tr - t} ms)`);
  check("after a browser start with many cookies, a change arrives in time", ok5 && Date.now() - tr < 8_000, Date.now() - tr);
  // months of churn: records of cookies long gone (deletions) pile up; every browser keeps one entry per record
  const B = await box(), recs: any[] = [];
  for (let i = 0; i < TOMBS; i++) { const d = { name: "gone" + i, value: "", domain: `t${i % 500}.old.test`, hostOnly: true, path: "/", secure: false, httpOnly: false, sameSite: "lax" }; const id = await B.id(d); recs.push({ id, t: Date.now() - 1e9, data: await B.seal(id, { c: null, d }) }); }
  t = Date.now(); for (let i = 0; i < recs.length; i += 1000) await api({ since: Number.MAX_SAFE_INTEGER, changes: recs.slice(i, i + 1000) });
  await until(async () => (await status(a)).count >= 0 && Object.keys((await a.b.store("known")).known).length >= have + TOMBS, 600_000);
  log(`${TOMBS} old deletions taken in after ${Date.now() - t} ms; storage ${await a.b.js("chrome.storage.local.getBytesInUse(null)")} bytes (Chrome's quota: ${await a.b.js("chrome.storage.local.QUOTA_BYTES")})`);
  t = Date.now(); await a.b.set({ url: "http://live.bulk.test/", name: "live", value: "2", expirationDate: exp });
  const ok3 = await until(async () => (await b.b.get("live"))[0]?.value === "2", 120_000); const lat2 = Date.now() - t;
  log(`latency with ${TOMBS} more records: ${lat2} ms`); check("a change still arrives in time with many old records", ok3 && lat2 < 15_000, lat2);
  // a burst of 300 changes (a page setting many cookies), timed end to end
  t = Date.now(); await a.b.js(`Promise.all(Array.from({length: 300}, (_, i) => chrome.cookies.set({ url: "http://burst" + (i % 3) + "-bulk.test/", name: "u" + i, value: "x", expirationDate: ${exp} })))`);   // 100 per site: Chrome keeps 180 per site
  const ok4 = await until(async () => (await b.b.js(`chrome.cookies.getAll({}).then(l => l.filter(c => c.domain.startsWith("burst")).length)`)) === 300, 300_000);
  log(`300-cookie burst arrived after ${Date.now() - t} ms`); check("a 300-cookie burst arrives", ok4);
  const st = await Promise.all([a, b].map(status));
  check("no errors after the bulk run", st.every(z => !z.error), st.map(z => z.error));
  // the extension's own cost with this big state: reading all of it (each wake-up) and writing all of it (what a full save costs)
  const cost = await a.b.js(`(async () => { const r = []; for (let i = 0; i < 5; i++) { let t = performance.now(); const s = await chrome.storage.local.get(null);
    const get = performance.now() - t; t = performance.now(); await chrome.storage.local.set(s); r.push([get, performance.now() - t]); }
    const med = k => Math.round(r.map(x => x[k]).sort((x, y) => x - y)[2]); return { readAll: med(0), writeAll: med(1) }; })()`);
  log(`state cost (median of 5): reading all ${cost.readAll} ms, writing all ${cost.writeAll} ms, ${await a.b.js("chrome.storage.local.getBytesInUse(null)")} bytes`);
  // a quiet minute: how much the extension writes when nothing changes (wrapping storage.local.set in the worker)
  const probe = `(globalThis.__w ??= (() => { const w = { n: 0, bytes: 0 }, set = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = o => { w.n++; w.bytes += JSON.stringify(o).length; return set(o); }; return w; })(), globalThis.__w)`;
  await a.b.sw(probe); await sleep(60_000); const w = await a.b.sw(probe);
  log(`quiet minute: ${w.n} saves, ${Math.round(w.bytes / 1024)} KB written`);
}

// --- MAX_ROWS reached ----------------------------------------------------------------------------------------------------
async function limits() {
  await serverUp({ MAX_ROWS: "40" });
  const a = mk("a", "chrome", EXT), b = mk("b", "chrome", EXT); all.push(a, b);
  await Promise.all([launch(a), launch(b)]);
  const exp = Math.round(Date.now() / 1000 + 86400);
  for (let i = 0; i < 30; i++) await a.b.set({ url: `http://lim${i % 5}.test/`, name: "c" + i, value: "1", expirationDate: exp });
  await a.b.msg({ do: "create", server: a.plug.url }); a.joined = true; code = (await a.b.msg({ do: "code" })).ok; key = L.parseCode(code).key;
  await join_(b);
  for (let i = 30; i < 60; i++) await a.b.set({ url: `http://lim${i % 5}.test/`, name: "c" + i, value: "1", expirationDate: exp });
  await sleep(6000);
  const nb = await b.b.js(`chrome.cookies.getAll({}).then(l => l.filter(c => c.domain.endsWith("test")).length)`), sa = await status(a);
  log(`a has 60 cookies, b got ${nb}; a reports error=${JSON.stringify(sa.error)} note=${JSON.stringify(sa.note)} pending=${sa.pending}`);
  check("when the server is full, the browser says so", nb === 60 || /server is full/.test(sa.note), { b: nb, a: sa.error, note: sa.note });
}
