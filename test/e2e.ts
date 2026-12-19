// Real Chrome profiles, a real Firefox, the real extension and server, and a tiny site with real logins.
// bun test/e2e.ts   (SYNC_SERVER=http://… to test a deployed server; FIREFOX=<binary> to pick a Firefox, FIREFOX=none to skip it)
// The server is the Rust server in server/ (built with cargo, or SERVER_BIN=<binary>).
// Compatibility with an older release (optional): OLD_EXT=<old extension folder> OLD_SERVER=<old server.ts> bun test/e2e.ts
// runs the old extension next to this one, swaps the old Bun server and the new server on the same database, and upgrades
// the old install in place. The old folders are only read (copied to a temp dir).
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as L from "../extension/lib.js";
import { Browser, Firefox, Plug, buildFirefox, clockCopy, env, firefoxBin, root, sleep, until } from "./browsers.ts";
import { serverCmd } from "./server-cmd";
const tmp = env.tmp = realpathSync(mkdtempSync("/tmp/cookie-sync-"));
const VERSION = (await Bun.file(join(root, "extension/manifest.json")).json()).version;
let fails = 0;
const check = (name: string, ok: boolean, info: unknown = "") => { if (!ok) fails++; console.log(ok ? "PASS" : "FAIL", name, ok ? "" : JSON.stringify(info)); };

const procs = env.procs;
let url = process.env.SYNC_SERVER!;
const SERVER = serverCmd();
const serve = async (cmd: string[], dir: string, port: number) => {
  const p = Bun.spawn(cmd, { env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: "127.0.0.1" }, stdout: "ignore", stderr: "inherit" });
  procs.push(p);
  await until(() => fetch(`http://127.0.0.1:${port}/alive`).then(r => r.ok, () => false), 5000);
  return p;
};
let mainServer: any;
if (!url) { mainServer = await serve(SERVER, tmp, 18992); url = "http://127.0.0.1:18992"; }
const sessions = new Set<string>();
const app = Bun.serve({ port: 18993, hostname: "127.0.0.1", fetch(q) {
  const u = new URL(q.url), sid = /sid=([\w-]+)/.exec(q.headers.get("cookie") ?? "")?.[1];
  const h: any = { "content-type": "text/html" };
  if (u.pathname === "/login") { const id = crypto.randomUUID(); sessions.add(id); h["set-cookie"] = `sid=${id}; HttpOnly; Path=/; Max-Age=86400`; return new Response("in", { headers: h }); }
  if (u.pathname === "/logout") { sessions.delete(sid!); h["set-cookie"] = "sid=; Path=/; Max-Age=0"; return new Response("out", { headers: h }); }
  if (u.pathname === "/anon") { const r = new Headers(h); r.append("set-cookie", "csrf=1; HttpOnly; Path=/; Max-Age=86400"); r.append("set-cookie", "anon=1; HttpOnly; Path=/; Max-Age=86400"); return new Response("anon", { headers: r }); }
  if (!sid) h["set-cookie"] = "visitor=1; Path=/; Max-Age=86400";
  return new Response(sid && sessions.has(sid) ? "IN" : "OUT", { headers: h });
} });

try {
  const only = process.env.ONLY;   // ONLY=firefox or ONLY=sync: just that part, while working on it
  if (!only) await chromeOnly();
  if (!firefoxBin) console.log("SKIP Firefox (not installed; set FIREFOX to its binary)");
  else if (!only || only === "firefox") await firefox(S);
  if (!only || only === "sync") await sync();
  if (process.env.OLD_EXT && process.env.OLD_SERVER) await compat(S);
  else console.log("SKIP compatibility with an older release (set OLD_EXT and OLD_SERVER)");
} catch (e) { fails++; console.error(e); }
finally { for (const p of procs) p.kill(); app.stop(true); await sleep(800); rmSync(tmp, { recursive: true, force: true }); }
console.log(fails ? `${fails} FAILED` : "ALL PASSED"); process.exit(fails ? 1 : 0);

function S(n: string) { return `http://${n}.test:18993`; }
// Cookies of one name on a host, on its parent domain and on another path are three records. Deleting one of them,
// in any browser, must leave the other two everywhere (Chrome's cookies.remove() would take all three).
async function twins(label: string, x: any, ys: any[], host: string) {
  const exp = Math.round(Date.now() / 1000 + 5e6), all = [x, ...ys];
  const vals = async (b: any) => (await b.get("twin")).filter((c: any) => c.domain.replace(/^\./, "") === host).map((c: any) => c.value).sort().join();
  const everywhere = (v: string) => until(async () => (await Promise.all(all.map(vals))).every(z => z === v), 15000);
  await x.set({ url: `http://${host}/`, name: "twin", value: "host", expirationDate: exp });
  await x.set({ url: `http://${host}/`, domain: host, name: "twin", value: "domain", expirationDate: exp });
  await x.set({ url: `http://${host}/a`, path: "/a", name: "twin", value: "path", expirationDate: exp });
  check(`${label}: same-named cookies arrive as three`, await everywhere("domain,host,path"), await Promise.all(all.map(vals)));
  await x.set({ url: `http://${host}/a`, path: "/a", name: "twin", value: "", expirationDate: 1 });   // as a site deletes it
  await sleep(5000);
  check(`${label}: deleting the /a one leaves the others everywhere`, await everywhere("domain,host"), await Promise.all(all.map(vals)));
  await ys[0].set({ url: `http://${host}/`, domain: host, name: "twin", value: "", expirationDate: 1 });
  await sleep(5000);
  check(`${label}: deleting the domain one leaves the host one everywhere`, await everywhere("host"), await Promise.all(all.map(vals)));
}
async function chromeOnly() {
  const a = new Browser("a", 18994), b = new Browser("b", 18995);
  await Promise.all([a.launch(), b.launch()]);
  await a.go(S("one") + "/login"); await a.go(S("two") + "/"); await b.go(S("two") + "/login"); await b.go(S("one") + "/"); await b.go(S("three") + "/login");
  const bad0 = await a.msg({ do: "create", server: "not a url" }); check("create refuses a bad server address", /server address/.test(bad0.error ?? ""), bad0);
  const c = await a.msg({ do: "create", server: url + "/" }); check("first browser starts syncing", c.ok?.joined, c.error ?? c);
  const code = (await a.msg({ do: "code" })).ok;
  const bad = await b.msg({ do: "join", code: url + "#" + "A".repeat(43) }); check("wrong code is refused", !!bad.error && !(await b.msg({ do: "status" })).ok.configured, bad);
  const j = await b.msg({ do: "join", code }); check("second browser joins", j.ok?.joined, j.error ?? j);
  check("A's login works in B", (await b.go(S("one"))) === "IN");
  check("B's login reaches A, beating A's visitor cookie", await until(async () => (await a.go(S("two"))) === "IN"));
  check("B keeps its own login", (await b.go(S("two"))) === "IN");
  check("site only B had reaches A", await until(async () => (await a.go(S("three"))) === "IN"));

  let t = Date.now(); await a.go(S("live") + "/login"); check("live login A→B", await until(async () => (await b.go(S("live"))) === "IN")); console.log("     took ms", Date.now() - t);
  // a third browser: any number of browsers can share one code
  const d = new Browser("d", 18997); await d.launch();
  const j3 = await d.msg({ do: "join", code }); check("third browser joins", j3.ok?.joined, j3.error ?? j3);
  check("third browser gets the existing login", await until(async () => (await d.go(S("live"))) === "IN"));
  await d.go(S("three") + "/login");
  check("login in the third browser reaches the other two", await until(async () => (await a.go(S("three"))) === "IN" && (await b.go(S("three"))) === "IN"));
  await a.go(S("three") + "/logout");
  check("logout reaches the other two", await until(async () => (await b.go(S("three"))) === "OUT" && (await d.go(S("three"))) === "OUT"));
  await d.close();
  await b.go(S("back") + "/login"); check("live login B→A", await until(async () => (await a.go(S("back"))) === "IN"));
  await b.go(S("live") + "/logout"); check("logout in B removes it in A", await until(async () => !(await a.get("sid")).some((c: any) => c.domain === "live.test")));
  // the server down for 70 s while both browsers wait in a long poll, then back on the same database and port: both
  // directions resume within seconds, without reloading the extension (receiving used to stop until the next alarm or longer)
  if (mainServer) {
    await sleep(3000);
    mainServer.kill(9); await mainServer.exited; await sleep(70_000);
    mainServer = await serve(SERVER, tmp, 18992);
    let t0 = Date.now(); await a.set({ url: "http://rs.test/", name: "rs1", value: "a", expirationDate: Date.now() / 1000 + 3600 });
    check("after a server restart, A → B resumes at once", await until(async () => (await b.get("rs1")).length === 1, 10_000)); console.log("     took ms", Date.now() - t0);
    t0 = Date.now(); await b.set({ url: "http://rs.test/", name: "rs2", value: "b", expirationDate: Date.now() / 1000 + 3600 });
    check("after a server restart, B → A resumes at once", await until(async () => (await a.get("rs2")).length === 1, 10_000)); console.log("     took ms", Date.now() - t0);
    // a short restart (a few seconds): the waiting requests fail at once, and receiving must start again by itself,
    // not only at the next 30-second alarm
    for (let round = 0; round < 3; round++) {
      await sleep(4000);
      mainServer.kill(9); await mainServer.exited; await sleep(3000);
      mainServer = await serve(SERVER, tmp, 18992);
      t0 = Date.now(); await a.set({ url: "http://rs.test/", name: "rq" + round, value: "a", expirationDate: Date.now() / 1000 + 3600 });
      check(`after a short server restart (${round + 1}/3), B receives within seconds`, await until(async () => (await b.get("rq" + round)).length === 1, 9_000), Date.now() - t0);
    }
  }
  // clear one site with the popup's button: deleted here and in the other browsers, other sites untouched
  {
    await a.go(S("clr") + "/login");
    for (let i = 0; i < 6; i++) await a.set({ url: `http://s${i}.clr.test/`, name: "c" + i, value: "1", expirationDate: Date.now() / 1000 + 3600 });
    await a.set({ url: "http://clr.test/", name: "_ga", value: "track" });
    const onB = async () => (await b.js(`chrome.cookies.getAll({domain:"clr.test"})`)).length;
    await until(async () => (await onB()) >= 7);
    const otherB = (await b.js(`chrome.cookies.getAll({})`)).filter((c: any) => !c.domain.endsWith("clr.test")).length;
    await a.go(S("clr"));
    const [t] = await a.js(`chrome.tabs.query({url:"http://clr.test/*"})`);
    const pop = await a.open(`chrome-extension://${a.ext}/popup.html?tab=${t.id}`);
    check("popup: shows the open site and its cookies", await until(async () => /^clr\.test$/.test(await a.js(`document.getElementById("site-name").textContent`, pop)) &&
      /^8 cookies · synced$/.test(await a.js(`document.getElementById("site-meta").textContent`, pop))), await a.js(`document.getElementById("site-meta").textContent`, pop));
    await a.js(`document.getElementById("clear").click()`, pop);
    check("popup: Clear asks first and says it signs out everywhere", await until(async () => /other synced browsers/.test(await a.js(`document.getElementById("clear-confirm").hidden ? "" : document.getElementById("clear-text").textContent`, pop))));
    await a.js(`document.getElementById("clear-go").click()`, pop);
    check("popup: Clear deletes all cookies of the site here", await until(async () => (await a.js(`chrome.cookies.getAll({domain:"clr.test"})`)).length === 0 &&
      /^Deleted 8 cookies of clr\.test/.test(await a.js(`document.getElementById("cleared-text").textContent`, pop))), await a.js(`document.getElementById("cleared-text").textContent`, pop));
    const t0 = Date.now();
    check("cleared site is deleted in the other browser", await until(async () => (await onB()) === 0, 15000), await b.js(`chrome.cookies.getAll({domain:"clr.test"})`));
    console.log("     took ms", Date.now() - t0);
    check("clearing one site leaves other sites alone", (await b.js(`chrome.cookies.getAll({})`)).filter((c: any) => !c.domain.endsWith("clr.test")).length >= otherB);
    check("clearing one site is not taken for clear browsing data", !(await a.msg({ do: "status" })).ok.note);
    const bad = await a.msg({ do: "clearSite", site: "com" });
    check("clearSite refuses something that isn't a site", /Not a website/.test(bad.error ?? ""), bad);
    await a.cmd("Target.closeTarget", { targetId: (await a.cmd("Target.getTargets")).targetInfos.find((x: any) => x.url.includes("popup.html?tab="))?.targetId }).catch(() => {});
  }

  const exp = Date.now() / 1000 + 5e6;
  await a.set({ url: "https://x.sec.test/", name: "__Host-s", value: "ü=;1", secure: true, httpOnly: true, sameSite: "strict", path: "/", expirationDate: exp }).catch(() => {});
  await a.set({ url: "https://x.sec.test/", name: "__Host-s", value: "v1", secure: true, httpOnly: true, sameSite: "strict", path: "/", expirationDate: exp });
  await a.set({ url: "https://x.sec.test/", name: "part", value: "p", secure: true, sameSite: "no_restriction", partitionKey: { topLevelSite: "https://top.test" }, expirationDate: exp });
  await a.set({ url: "https://x.sec.test/", domain: "sec.test", name: "sess", value: "s" });
  const same = async (n: string) => { const [x] = await a.get(n), [y] = await b.get(n); if (x && y) { delete x.storeId; delete y.storeId; } return !!y && JSON.stringify(x) === JSON.stringify(y); };
  for (const n of ["__Host-s", "part", "sess"]) check(`attributes identical: ${n}`, await until(() => same(n)), [await a.get(n), await b.get(n)]);
  await twins("Chrome", a, [b], "tw.test");

  await a.set({ url: "https://accounts.google.com/", name: "SID", value: "g" }); await a.set({ url: "https://x.sec.test/", name: "cf_clearance", value: "g" }); await sleep(2500);
  check("excluded site and bot-check cookies stay local", !(await b.get("SID")).length && !(await b.get("cf_clearance")).length);

  const seq = () => a.js("chrome.storage.local.get('seq').then(x=>x.seq)"); await sleep(1500); const s1 = await seq(); await sleep(6000); check("no echo loop when idle", s1 === await seq(), [s1, await seq()]);

  const before = (await b.get("sid")).length; for (let i = 0; i < 4; i++) await a.set({ url: `https://m${i}.test/`, name: "m", value: "1" }); await until(async () => (await b.get("m")).length === 4);
  await a.js("chrome.cookies.getAll({}).then(l=>Promise.all(l.map(c=>chrome.cookies.remove({url:(c.secure?'https':'http')+'://'+c.domain.replace(/^\\./,'')+c.path,name:c.name}))))"); await sleep(6000);
  check("clearing all cookies in A does not log B out", (await b.get("sid")).length === before && !(await a.get("sid")).length, [before, (await b.get("sid")).length]);
  // session cookies: one A had ends with A's restart; one made elsewhere while A was closed reaches A when it starts
  await a.set({ url: "https://ss.test/", name: "had", value: "1" }); await until(async () => (await b.get("had")).length === 1);
  await a.close(); await b.set({ url: "https://ss.test/", name: "fresh", value: "1" }); await sleep(2000);
  const a2 = new Browser("a", 18996); await a2.launch();
  check("A gets its logins back after restart", await until(async () => (await a2.go(S("one"))) === "IN"), await a2.msg({ do: "status" }));
  check("a session cookie made elsewhere while A was closed reaches A", await until(async () => (await a2.get("fresh")).length === 1));
  check("A's own session cookie ended with its restart and stays gone", !(await a2.get("had")).length && (await b.get("had")).length === 1, [await a2.get("had"), await b.get("had")]);
  await b.go(S("offline") + "/login");
  check("sync still runs after restart", await until(async () => (await a2.go(S("offline"))) === "IN"));
  // the same through the real popup: disconnect, then join again with the buttons
  await b.js(`window.confirm=()=>true; document.getElementById("leave").click()`); check("popup: disconnect shows setup", await until(() => b.js(`!document.getElementById("setup").hidden`)));
  await b.js(`document.getElementById("code").value=${JSON.stringify(code)}; document.getElementById("join").click()`);
  check("popup: join shows status", await until(() => b.js(`!document.getElementById("main").hidden && /^In sync/.test(document.getElementById("msg").textContent)`)), await b.js("document.getElementById('msg').textContent"));
  if (process.env.SHOT) { const r = await b.cmd("Page.captureScreenshot", { clip: { x: 0, y: 0, width: 340, height: 520, scale: 2 } }, b.page); await Bun.write(process.env.SHOT, Buffer.from(r.data, "base64")); }
  const st = (await b.msg({ do: "status" })).ok; check("no errors reported", st.error === "" && st.pending === 0, st);
  check("popup: status view shows server and synced cookies", await until(() => b.js(`document.getElementById("s-server").textContent === ${JSON.stringify(url)} && +document.getElementById("s-count").textContent.replace(/\D/g, "") > 0 && document.getElementById("s-last").textContent === "now" && document.getElementById("s-recv").textContent === "live"`)),
    await b.js(`document.querySelector(".stats").innerText`));

  // the option for clearing many sites at once (clear browsing data) in A
  {
    const far = Math.round(Date.now() / 1000) + 86400, clear = (n: string) => a2.js(`chrome.cookies.getAll({name:${JSON.stringify(n)}}).then(l=>Promise.all(l.map(c=>chrome.cookies.remove({url:"https://"+c.domain.replace(/^\\./,"")+c.path,name:c.name}))))`);
    const many = async (n: string) => { for (let i = 0; i < 5; i++) await b.set({ url: `https://${n}${i}.test/`, name: n, value: "1", expirationDate: far }); return until(async () => (await a2.get(n)).length === 5); };
    check("option: popup shows the default", (await a2.msg({ do: "status" })).ok.mass === "restore");
    await a2.msg({ do: "mass", mode: "away" });
    check("away: 5 sites arrive in A", await many("aw"));
    await clear("aw"); await sleep(7000);
    check("away: the other browser keeps them", (await b.get("aw")).length === 5 && /stay away/.test((await a2.msg({ do: "status" })).ok.note), (await a2.msg({ do: "status" })).ok.note);
    await b.set({ url: "https://aw0.test/", name: "aw", value: "2", expirationDate: far }); await sleep(3000);
    check("away: a change in another browser does not bring them back", !(await a2.get("aw")).length, await a2.get("aw"));
    await a2.set({ url: "https://aw1.test/", name: "aw", value: "mine", expirationDate: far });
    check("away: signing in here again syncs that cookie again", await until(async () => (await b.get("aw")).some((c: any) => c.domain === "aw1.test" && c.value === "mine")));
    await a2.msg({ do: "mass", mode: "all" });
    check("all: 5 sites arrive in A", await many("al"));
    await clear("al");
    check("all: clearing them in A clears them everywhere", await until(async () => !(await b.get("al")).length, 15_000), await b.get("al"));
    await a2.msg({ do: "mass", mode: "restore" }); await a2.msg({ do: "dismiss" });
  }

  // pause: nothing comes in while paused, it catches up on resume
  await b.js(`document.getElementById("pause").click()`);
  check("popup: pause", await until(async () => (await b.msg({ do: "status" })).ok.paused && (await b.badge()) === "off"));
  await a2.go(S("paused") + "/login"); await sleep(3000);
  check("paused browser receives nothing", (await b.go(S("paused"))) === "OUT");
  await b.js(`document.getElementById("pause").click()`);
  check("resume catches up", await until(async () => (await b.go(S("paused"))) === "IN") && (await b.badge()) === "");

  // own additions to the never-synced list
  const ex = await b.msg({ do: "exclude", list: [...st.exclude.filter((x: string) => x !== "paypal.com"), "https://www.Excl.test/path"] });
  check("exclusion list keeps additions and removals apart", ex.ok?.excludeAdded?.join() === "excl.test" && ex.ok?.excludeRemoved?.join() === "paypal.com", ex);
  await a2.go(S("excl") + "/login"); await a2.go(S("incl") + "/login");
  check("site added to the list stays out", await until(async () => (await b.go(S("incl"))) === "IN") && (await b.go(S("excl"))) === "OUT");
  // the popup acts on what it shows: wait until it shows the list changed above. It refreshes every 2 s, but Chrome
  // throttles timers of a tab hidden for over 5 minutes to once a minute, so bring the popup tab to the front first
  await b.cmd("Page.bringToFront", {}, b.page);
  await until(() => b.js(`!document.getElementById("defaults").hidden && document.getElementById("exclude").value.split("\\n").includes("excl.test")`), 70_000);
  await b.js(`document.getElementById("defaults").click()`);
  check("popup: restore built-in sites", await until(async () => { const s = (await b.msg({ do: "status" })).ok; return s.exclude.includes("paypal.com") && s.exclude.includes("excl.test"); }, 30_000),
    { status: await b.msg({ do: "status" }).then(r => ({ add: r.ok?.excludeAdded, off: r.ok?.excludeRemoved })), popup: await b.js(`document.getElementById("exclude").value.split("\\n").filter(x => /excl|paypal/.test(x))`), url: await b.js("location.href") });
  if (!process.env.SYNC_SERVER) { const raw = (await Promise.all(readdirSync(tmp).filter(f => f.startsWith("sync.db")).map(f => Bun.file(join(tmp, f)).text()))).join(""); check("server data contains no site names or sessions", !/\.test|__Host|sid/.test(raw) && ![...sessions].some(s => raw.includes(s))); }
  await a2.close(); await b.close();

  if (mainServer) {   // error badge: server gone
    mainServer.kill(); await mainServer.exited;
    const b2 = new Browser("b", 18995); await b2.launch();
    await b2.go(S("down") + "/login");
    check("unreachable server shows an error and a badge", await until(async () => { const s = (await b2.msg({ do: "status" })).ok; return /reach/.test(s.error) && (await b2.badge()) === "!"; }, 15000), (await b2.msg({ do: "status" })).ok);
    // a login made while the server was away must survive the next browser start (not be replaced by the older synced one)
    const sid = async (br: Browser) => (await br.get("sid")).find((c: any) => c.domain === "one.test")?.value;
    const was = await sid(b2); await b2.go(S("one") + "/login"); const now = await sid(b2); await sleep(1500);
    await b2.close();
    mainServer = await serve(SERVER, tmp, 18992);
    const b3 = new Browser("b", 18995); await b3.launch();
    check("unsent login survives restart and is sent", now !== was && await until(async () => (await b3.msg({ do: "status" })).ok.pending === 0) && (await sid(b3)) === now, [was, now, await sid(b3)]);
    await b3.close();
  }
}

async function compat(S: (n: string) => string) {
  console.log("--- compatibility with the older release");
  const up = join(tmp, "ext-up"), oldSrv = join(tmp, "old-server.ts"), data = join(tmp, "compat-data"), port = 18997, u = `http://127.0.0.1:${port}`;
  cpSync(process.env.OLD_EXT!, up, { recursive: true }); cpSync(process.env.OLD_SERVER!, oldSrv);
  mkdirSync(data);
  const o = new Browser("old", 18998, up), n = new Browser("new", 18999);
  await Promise.all([o.launch(), n.launch()]);
  const oldVer = await o.js("chrome.runtime.getManifest().version");
  check(`old extension loaded (v${oldVer})`, oldVer !== VERSION, oldVer);
  let srv = await serve(serverCmd(oldSrv), data, port);
  await o.go(S("c1") + "/login");
  const c = await o.msg({ do: "create", server: u }); check("old ext + old server: create", c.ok?.joined, c);
  check("old ext stores its server address", (await o.store("server")).server === u);
  const code = (await o.msg({ do: "code" })).ok;
  const j = await n.msg({ do: "join", code }); check("new ext joins through the old server", j.ok?.joined, j);
  check("old → new (old server)", await until(async () => (await n.go(S("c1"))) === "IN"));
  await n.go(S("c2") + "/login"); check("new → old (old server)", await until(async () => (await o.go(S("c2"))) === "IN"));

  const swap = async (cmd: string[]) => { srv.kill(); await srv.exited; srv = await serve(cmd, data, port); };
  await swap(SERVER);
  await o.go(S("c3") + "/login"); check("old → new (new server on the old database)", await until(async () => (await n.go(S("c3"))) === "IN", 45000));
  await n.go(S("c4") + "/login"); check("new → old (new server on the old database)", await until(async () => (await o.go(S("c4"))) === "IN", 45000));
  await swap(serverCmd(oldSrv));
  await o.go(S("c5") + "/login"); check("old → new (back on the old server)", await until(async () => (await n.go(S("c5"))) === "IN", 45000));
  await n.go(S("c6") + "/login"); check("new → old (back on the old server)", await until(async () => (await o.go(S("c6"))) === "IN", 45000));
  if (firefoxBin) {   // Firefox joins the old extension's space on the old server
    const f = new Firefox("fold", 19003, buildFirefox()); await f.launch();
    const j = await f.msg({ do: "join", code }); check("Firefox joins the old extension's code (old server)", j.ok?.joined, j);
    check("old Chrome → Firefox", await until(async () => (await f.go(S("c1"))) === "IN"));
    const seq0 = (await o.store("seq")).seq, exp = Math.round(Date.now() / 1000 + 5e6);
    await f.go(S("cf1") + "/login");
    await f.set({ url: "https://x.cfsec.test/", domain: "cfsec.test", name: "__Secure-o", value: "1", secure: true, httpOnly: true, sameSite: "no_restriction", expirationDate: exp });
    await f.set({ url: "http://x.cfsec.test/", name: "o-sess", value: "1" });
    await f.set({ url: "https://x.cfsec.test/", name: "o-strict", value: "1", secure: true, sameSite: "strict", expirationDate: exp });
    check("Firefox → old Chrome: login and cookie attributes", await until(async () => (await o.go(S("cf1"))) === "IN" &&
      (await Promise.all(["__Secure-o", "o-sess", "o-strict"].map(async x => (await o.get(x)).length === 1))).every(Boolean), 45000),
      await Promise.all(["__Secure-o", "o-sess", "o-strict"].map(x => o.get(x))));
    await o.go(S("cf2") + "/login"); check("old Chrome → Firefox, live", await until(async () => (await f.go(S("cf2"))) === "IN", 45000));
    await f.go(S("cf1") + "/logout"); check("logout Firefox → old Chrome", await until(async () => (await o.go(S("cf1"))) === "OUT", 45000));
    const so = (await o.msg({ do: "status" })).ok, sf = (await f.msg({ do: "status" })).ok;
    check("old Chrome reads Firefox's records without errors and moves on", !so.error && !sf.error && (await o.store("seq")).seq > seq0, { so, sf });
    await f.close();
  } else console.log("SKIP Firefox with the older release (Firefox not installed)");
  await swap(SERVER);
  await n.go(S("c2") + "/logout"); check("logout new → old", await until(async () => !(await o.get("sid")).some((c: any) => c.domain === "c2.test"), 45000));

  // in-place upgrade of the old install, with a customised never-synced list
  const list = (await o.msg({ do: "status" })).ok.exclude.filter((x: string) => x !== "paypal.com").concat("custom.test");
  await o.msg({ do: "exclude", list });
  const before = await o.store();
  await o.close();
  rmSync(up, { recursive: true, force: true }); cpSync(join(root, "extension"), up, { recursive: true });
  // Chrome would keep running its cached copy of the old worker script (the Reload button in chrome://extensions
  // refreshes it); drop that cache. Extension storage (chrome.storage.local) is left exactly as v1.0.0 wrote it.
  rmSync(join(tmp, "old/Default/Service Worker"), { recursive: true, force: true });
  const o2 = new Browser("old", 19000, up); await o2.launch();
  const v = await o2.js("chrome.runtime.getManifest().version");
  check(`the ${VERSION} worker runs`, await until(async () => "needsGrant" in ((await o2.msg({ do: "status" })).ok ?? {}), 15000));
  const st = (await o2.msg({ do: "status" })).ok;
  check(`upgraded in place to ${VERSION}, still configured with the same server`, v === VERSION && st.configured && st.joined && st.server === u && before.server === u, { v, st });
  const want = L.effectiveExclude(["custom.test"], ["paypal.com"]);   // the customised list plus defaults added since
  check("upgrade keeps the customised list and adds new defaults", st.excludeAdded?.join() === "custom.test" && st.excludeRemoved?.join() === "paypal.com" &&
    [...st.exclude].sort().join() === [...want].sort().join(), st);
  check("upgrade keeps sync state (seq, known)", st.count >= Object.values(before.known).filter((k: any) => k.h !== "x").length && (await o2.store("seq")).seq >= before.seq);
  await o2.go(S("c7") + "/login"); check("upgraded → new", await until(async () => (await n.go(S("c7"))) === "IN", 45000));
  await n.go(S("c8") + "/login"); check("new → upgraded", await until(async () => (await o2.go(S("c8"))) === "IN", 45000));
  const e = [(await o2.msg({ do: "status" })).ok, (await n.msg({ do: "status" })).ok]; check("no errors after compatibility run", e.every(s => !s.error), e);
  await o2.close(); await n.close(); srv.kill();
}

// Chrome and Firefox sharing one sync code, on a server of their own.
async function firefox(S: (n: string) => string) {
  console.log("--- Chrome and Firefox");
  const data = join(tmp, "ff-data"), port = 18990, u = `http://127.0.0.1:${port}`; mkdirSync(data);
  const srv = await serve(SERVER, data, port);
  const c = new Browser("cx", 19001), f = new Firefox("fx", 19002, buildFirefox());
  await Promise.all([c.launch(), f.launch()]);
  const ad = await f.addon();
  check(`Firefox ${(await f.chrome("Services.appinfo.version"))} loads the add-on (temporary) without manifest warnings`, ad?.active && ad.temporary && !ad.warnings.length, ad);
  check("Firefox has access to all sites after install", (await f.msg({ do: "status" })).ok?.access === true);

  await c.go(S("fa") + "/login"); await f.go(S("fb") + "/login");
  const cr = await c.msg({ do: "create", server: u }); check("Chrome starts syncing", cr.ok?.joined, cr);
  const code = (await c.msg({ do: "code" })).ok;
  const j = await f.msg({ do: "join", code }); check("Firefox joins with the code", j.ok?.joined, j);
  check("Chrome's login works in Firefox", (await f.go(S("fa"))) === "IN");
  check("Firefox's login reaches Chrome", await until(async () => (await c.go(S("fb"))) === "IN"));
  check("Firefox keeps its own login", (await f.go(S("fb"))) === "IN");
  let t = Date.now(); await f.go(S("fc") + "/login"); check("live login Firefox → Chrome", await until(async () => (await c.go(S("fc"))) === "IN")); console.log("     took ms", Date.now() - t);
  t = Date.now(); await c.go(S("fd") + "/login"); check("live login Chrome → Firefox", await until(async () => (await f.go(S("fd"))) === "IN")); console.log("     took ms", Date.now() - t);
  await f.go(S("fc") + "/logout"); check("logout Firefox → Chrome", await until(async () => (await c.go(S("fc"))) === "OUT"));
  await c.go(S("fd") + "/logout"); check("logout Chrome → Firefox", await until(async () => (await f.go(S("fd"))) === "OUT"));

  // attributes, both ways
  const exp = Math.round(Date.now() / 1000 + 5e6) + 0.25, sec = "https://x.fsec.test/";
  await c.set({ url: sec, name: "__Host-c", value: "c+ü%3D", secure: true, httpOnly: true, sameSite: "strict", path: "/", expirationDate: exp });
  await c.set({ url: sec, domain: "fsec.test", name: "c-sess", value: "s" });
  await c.set({ url: "http://y.fsec.test/p", name: "c-lax", value: "l", sameSite: "lax", path: "/p", expirationDate: exp });
  await c.set({ url: sec, name: "c-part", value: "p", secure: true, sameSite: "no_restriction", partitionKey: { topLevelSite: "https://top.test" }, expirationDate: exp });
  await f.set({ url: sec, domain: "fsec.test", name: "__Secure-f", value: "v f", secure: true, httpOnly: true, sameSite: "lax", expirationDate: exp });
  await f.set({ url: "http://y.fsec.test/", name: "f-sess", value: "1" });
  await f.set({ url: sec, name: "f-none", value: "n", secure: true, sameSite: "no_restriction", expirationDate: exp });
  await f.set({ url: sec, name: "f-part", value: "p", secure: true, partitionKey: { topLevelSite: "https://top.test" }, expirationDate: exp });
  await f.set({ url: sec, name: "f-cont", value: "1", storeId: "firefox-container-1" });
  const keys = ["name", "value", "domain", "hostOnly", "path", "secure", "httpOnly", "sameSite", "session"];
  const same = async (n: string) => {
    const [x] = await c.get(n), [y] = await f.get(n);
    return !!x && !!y && keys.every(k => x[k] === y[k]) && !x.expirationDate === !y.expirationDate && Math.abs((x.expirationDate ?? 0) - (y.expirationDate ?? 0)) < 1;
  };
  for (const n of ["__Host-c", "c-sess", "c-lax", "__Secure-f", "f-sess", "f-none"]) check(`attributes survive Chrome ⇄ Firefox: ${n}`, await until(() => same(n)), [await c.get(n), await f.get(n)]);
  await sleep(2000);
  check("partitioned cookies stay in their browser", !(await f.get("c-part", true)).length && !(await c.get("f-part")).length && (await c.get("c-part")).length === 1);
  await twins("Firefox and Chrome", f, [c], "tw2.test");
  check("Firefox container cookies stay in Firefox", !(await c.get("f-cont")).length);

  // exclusions, both ways
  await f.set({ url: "https://accounts.firefox.com/", name: "fxa", value: "1" }); await f.set({ url: "https://accounts.google.com/", name: "SIDF", value: "1" });
  await f.set({ url: sec, name: "cf_clearance", value: "1" }); await c.set({ url: "https://www.mozilla.org/", name: "moz", value: "1" });
  await sleep(3000);
  check("excluded sites and bot-check cookies stay local, both ways", !(await c.get("fxa")).length && !(await c.get("SIDF")).length && !(await c.get("cf_clearance")).length && !(await f.get("moz")).length);

  // one record per cookie, whichever browser wrote it
  const B = await L.box(L.parseCode(code).key);
  const ids = async (br: any, n: string) => B.id(L.pick((await br.get(n)).find((x: any) => n !== "sid" || x.domain === "fa.test")));
  const cid = await Promise.all(["sid", "__Host-c", "__Secure-f"].map(n => ids(c, n))), fid = await Promise.all(["sid", "__Host-c", "__Secure-f"].map(n => ids(f, n)));
  const ck = (await c.store("known")).known, fk = (await f.store("known")).known;
  check("record ids are identical in Chrome and Firefox", cid.join() === fid.join() && cid.every(i => ck[i] && fk[i]), { cid, fid });
  check("every record Firefox knows is one Chrome knows", Object.keys(fk).every(i => ck[i]), Object.keys(fk).filter(i => !ck[i]).length);
  const seqs = async () => [(await c.store("seq")).seq, (await f.store("seq")).seq].join();
  await sleep(1500); const s1 = await seqs(); await sleep(6000); check("no echo loop between Chrome and Firefox when idle", s1 === await seqs(), [s1, await seqs()]);

  // Firefox suspends an idle event page after 30 s
  await sleep(40000);
  t = Date.now(); await f.go(S("fi") + "/login"); check("after 40 s idle: login Firefox → Chrome", await until(async () => (await c.go(S("fi"))) === "IN", 70000)); console.log("     took ms", Date.now() - t);
  t = Date.now(); await c.go(S("fj") + "/login"); check("after 40 s idle: login Chrome → Firefox", await until(async () => (await f.go(S("fj"))) === "IN", 70000)); console.log("     took ms", Date.now() - t);

  // access to all sites taken away in Firefox, then given back through the popup button
  await f.js(`chrome.permissions.remove({ origins: ["<all_urls>"] })`);
  await f.js("location.reload()").catch(() => {}); await sleep(1000);   // as if the popup were opened now
  const noAccess = async () => { const s = (await f.msg({ do: "status" })).ok;
    return [!s.access, s.needsGrant, /no access/.test(s.error), (await f.badge()) === "!", await f.js(`!document.getElementById("access").hidden && !document.getElementById("grant").hidden`)]; };
  check("without site access Firefox says so and shows the button", await until(async () => (await noAccess()).every(Boolean)), await noAccess());
  await c.go(S("fk") + "/login"); await sleep(3000);
  check("nothing is applied without access", (await f.go(S("fk"))) === "OUT");
  await f.click("grant");
  check("the Allow access button grants access", await until(async () => (await f.msg({ do: "status" })).ok.access === true), (await f.msg({ do: "status" })).ok);
  check("after access is back, Firefox catches up", await until(async () => (await f.go(S("fk"))) === "IN") && await until(async () => { const s = (await f.msg({ do: "status" })).ok; return !s.error && (await f.badge()) === ""; }));

  // restart: release Firefox forgets temporary add-ons; loading it again keeps its storage and sync state
  await f.close(); await f.launch(false);
  check("after a Firefox restart the temporary add-on is gone", (await f.addon()) === null);
  await c.go(S("fl") + "/login");
  await f.install();
  const st = (await f.msg({ do: "status" })).ok;
  check("loaded again, it is still joined with the same server", st.configured && st.joined && st.server === u, st);
  check("and catches up with what happened meanwhile", await until(async () => (await f.go(S("fl"))) === "IN") && (await f.go(S("fb"))) === "IN");
  // the popup's buttons in Firefox
  await f.click("copy");
  check("popup: Copy sync code", await until(async () => /^Copied/.test(await f.js(`document.getElementById("msg").textContent`))), await f.js(`document.getElementById("msg").textContent`));
  await f.js(`document.getElementById("leave").click()`); await sleep(300);
  check("popup: Disconnect asks for a second press in Firefox", await f.js(`document.getElementById("setup").hidden && /again/.test(document.getElementById("leave").textContent)`));
  await f.js(`document.getElementById("leave").click()`);
  check("popup: second press disconnects", await until(() => f.js(`!document.getElementById("setup").hidden`)));
  await f.js(`(document.getElementById("code").value = ${JSON.stringify(code)}, document.getElementById("join").click())`);
  check("popup: join again", await until(() => f.js(`!document.getElementById("main").hidden && /^In sync/.test(document.getElementById("msg").textContent)`)));
  check("still signed in everywhere after re-joining", (await f.go(S("fl"))) === "IN" && (await c.go(S("fb"))) === "IN");
  const e = [(await c.msg({ do: "status" })).ok, (await f.msg({ do: "status" })).ok];
  check("no errors in Chrome or Firefox", e.every(s => !s.error && !s.pending), e);
  await f.close(); await c.close(); srv.kill();
}

// Sync edge cases between two Chromes: B reaches the server through a proxy that can be unplugged, and runs a copy of
// the extension whose clock the test can move.
async function sync() {
  console.log("--- sync edge cases");
  const data = join(tmp, "sync-data"), port = 18988; mkdirSync(data);
  let srv = await serve(SERVER, data, port);
  const plug = new Plug(18989, `http://127.0.0.1:${port}`);
  const a = new Browser("sa", 18986), b = new Browser("sb", 18987, clockCopy(join(root, "extension"), join(tmp, "ext-clock")));
  await Promise.all([a.launch(), b.launch()]);
  const exp = () => Math.round(Date.now() / 1000 + 5e6);
  const val = async (br: Browser, name: string) => (await br.get(name))[0]?.value ?? null;
  const both = (name: string, v: string | null, ms = 15000) => until(async () => (await val(a, name)) === v && (await val(b, name)) === v, ms);
  const set = (br: Browser, host: string, name: string, value: string, e = exp()) => br.set({ url: `http://${host}/`, name, value, expirationDate: e });
  await set(a, "e1.test", "q", "start");
  const c = await a.msg({ do: "create", server: `http://127.0.0.1:${port}` }); check("sync: A starts", c.ok?.joined, c);
  const code = (await a.msg({ do: "code" })).ok;
  const j = await b.msg({ do: "join", code: plug.url + "#" + code.split("#")[1] }); check("sync: B joins through the proxy", j.ok?.joined, j);
  check("sync: B has A's cookie", await both("q", "start"));

  // the server down for 70 s while both browsers wait in a long poll, then back on the same database and port: both
  // directions resume within a few seconds, without reloading anything
  await sleep(3000);
  srv.kill(9); await srv.exited; await sleep(70_000);
  srv = await serve(SERVER, data, port);
  let t0 = Date.now(); await set(a, "e1.test", "sd", "a-after");
  check("sync: after a server restart, A → B resumes at once", await both("sd", "a-after", 10_000), [await val(a, "sd"), await val(b, "sd"), Date.now() - t0]);
  t0 = Date.now(); await set(b, "e1.test", "sd2", "b-after");
  check("sync: after a server restart, B → A resumes at once", await until(async () => (await val(a, "sd2")) === "b-after", 10_000), [await val(a, "sd2"), Date.now() - t0]);

  // a record that had already run out when it arrived: the older cookie must go, not stay in this browser only
  plug.down();
  await set(a, "e1.test", "q", "short", Math.round(Date.now() / 1000 + 3));
  await sleep(5000); plug.up();
  check("sync: a change that expired before it arrived removes the older cookie", await both("q", null, 45000), [await val(a, "q"), await val(b, "q")]);

  // B's clock is 10 minutes behind: a change B makes after taking A's must still win (and reach A), not be dropped by
  // the server as older, which left B with a value nobody else had
  await b.sw("globalThis.clockOffset = -600000");
  await set(a, "k1.test", "k", "from-a"); check("sync: B, clock 10 min behind, gets A's change", await both("k", "from-a"));
  await sleep(1500); await set(b, "k1.test", "k", "from-b");
  check("sync: B's later change wins although its clock is behind", await both("k", "from-b"), [await val(a, "k"), await val(b, "k")]);
  await set(b, "k1.test", "k2", "b"); await sleep(1500); await b.js(`chrome.cookies.remove({ url: "http://k1.test/", name: "k2" })`);
  check("sync: a deletion from that browser is sent after the usual hold", await until(async () => !(await val(a, "k2")) && !!(await b.store("pending")) && !Object.keys((await b.store("pending")).pending).length, 15000));
  await b.sw("globalThis.clockOffset = 0");

  // changed while sync was paused (or the add-on not loaded): on resume the change is kept and shared, unless another
  // browser changed the same cookie meanwhile; it used to be replaced by the older synced copy, signing you out
  for (const n of ["p", "r", "g"]) await set(a, "p1.test", n, "old");
  check("sync: cookies for the pause test arrive", await both("p", "old") && await both("r", "old") && await both("g", "old"));
  await b.msg({ do: "pause", on: true });
  await set(b, "p1.test", "p", "b-paused"); await set(b, "p1.test", "r", "b-paused"); await set(a, "p1.test", "r", "a-meanwhile");
  await sleep(1500);
  await b.js(`chrome.cookies.remove({ url: "http://p1.test/", name: "g" })`);   // deleted while paused: comes back (as after "clear on exit")
  await sleep(1000); await b.msg({ do: "pause", on: false });
  check("sync: a change made while paused survives resume and is shared", await both("p", "b-paused"), [await val(a, "p"), await val(b, "p")]);
  check("sync: unless another browser changed that cookie meanwhile", await both("r", "a-meanwhile"), [await val(a, "r"), await val(b, "r")]);
  check("sync: a cookie deleted while paused comes back", await both("g", "old"), [await val(a, "g"), await val(b, "g")]);

  // resumed, or a site taken back into sync, while the server cannot be reached: the comparison with the server must
  // still happen once it can; it used to be dropped until the next browser start
  await set(a, "rd.test", "rd", "old");
  check("sync: cookies for the retry test arrive", await both("rd", "old"));
  await b.msg({ do: "pause", on: true });
  await set(b, "rd.test", "rd", "b-paused");
  plug.down(); await b.msg({ do: "pause", on: false }); await sleep(2000); plug.up();
  check("sync: resumed while the server was unreachable, the change is shared once it is back", await both("rd", "b-paused", 60000), [await val(a, "rd"), await val(b, "rd")]);

  // a change this browser refuses (here: longer than any browser takes): the older cookie it keeps must not later look
  // like a change made here and be sent back to everyone (it was, on the next resume or browser start)
  await set(a, "rf.test", "rf", "old");
  check("sync: cookies for the refusal test arrive", await both("rf", "old"));
  const SB = await L.box(L.parseCode(code).key), rf = L.pick((await a.get("rf"))[0]), rid = await SB.id(rf);
  const big = { ...rf, value: "B".repeat(5000) };
  const srvApi = async (body: any) => (await fetch(`http://127.0.0.1:${port}/v1/sync`, { method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + SB.token, "content-type": "application/json" } })).json() as any;
  await srvApi({ since: Number.MAX_SAFE_INTEGER, changes: [{ id: rid, t: Date.now(), data: await SB.seal(rid, { c: big }) }] });
  await sleep(4000);
  await b.msg({ do: "pause", on: true }); await sleep(500); await b.msg({ do: "pause", on: false }); await sleep(4000);
  const rows = (await srvApi({ since: 0 })).changes as any[], mine = rows.find(x => x.id === rid);
  const now = mine && (await SB.open(rid, mine.data)).c?.value;
  check("sync: a change the browser refused is not undone by it later", now?.length === 5000, now?.slice(0, 10));

  // session cookies (no expiry) set elsewhere while this browser was paused: the comparison at resume took them for cookies
  // the browser had lost by being closed and skipped them, so they never arrived (also same-named ones on a host and its domain)
  const sw = async (br: Browser) => (await br.get("sw")).filter((c: any) => c.domain.replace(/^\./, "") === "sw.test").map((c: any) => `${c.hostOnly ? "h" : "d"}:${c.value}`).sort().join();
  await a.set({ url: "http://sw.test/", name: "sw", value: "old", expirationDate: exp() });
  check("sync: cookie for the session-cookie test arrives", await until(async () => (await sw(b)) === "h:old"));
  await b.msg({ do: "pause", on: true });
  await b.js(`chrome.cookies.remove({ url: "http://sw.test/", name: "sw" })`);   // lost here meanwhile (as by expiry), unknown to the extension
  await a.set({ url: "http://sw.test/", name: "sw", value: "new-host" });
  await a.set({ url: "http://sw.test/", domain: "sw.test", name: "sw", value: "new-domain" });
  await sleep(2500); await b.msg({ do: "pause", on: false });
  check("sync: session cookies changed elsewhere while paused arrive on resume", await until(async () => (await sw(b)) === "d:new-domain,h:new-host", 20000), [await sw(a), await sw(b)]);

  // a browser that visited many sites signed out (two anonymous HttpOnly cookies each, against one for the login)
  // joins: it must not sign the others out of all of them
  const js = Array.from({ length: 6 }, (_, i) => S(`jn${i}`));
  for (const s of js) await a.go(s + "/login");
  const cj = new Browser("sc", 18985); await cj.launch();
  for (const s of js) await cj.go(s + "/anon");
  const jc = await cj.msg({ do: "join", code: plug.url + "#" + code.split("#")[1] }); check("sync: a third browser joins", jc.ok?.joined, jc);
  await sleep(6000);
  const ins = async (br: Browser) => { const r: string[] = []; for (const s of js) r.push(await br.go(s)); return r.join(); };
  check("sync: joining after visiting sites signed out signs nobody out", (await ins(a)) === Array(6).fill("IN").join() && (await ins(cj)) === Array(6).fill("IN").join(), [await ins(a), await ins(cj)]);
  check("sync: and says what it did", /6 sites/.test((await cj.msg({ do: "status" })).ok.note), (await cj.msg({ do: "status" })).ok.note);
  await cj.close();

  // signed out of five sites one after another while offline (B's clock moves 11 s each time instead of waiting):
  // those are logouts to share, not a "clear browsing data" to keep local
  for (let i = 0; i < 5; i++) await set(a, `m${i}.test`, "mo", "in");
  check("sync: cookies for the logout test arrive", await until(async () => (await b.get("mo")).length === 5));
  plug.down();
  for (let i = 0; i < 5; i++) { await b.sw(`globalThis.clockOffset = ${(i + 1) * 11000}`); await b.js(`chrome.cookies.remove({ url: "http://m${i}.test/", name: "mo" })`); await sleep(300); }
  plug.up();
  check("sync: logouts made one by one while offline reach the others", await until(async () => !(await a.get("mo")).length, 45000), await a.get("mo"));
  check("sync: and are not taken for a clear of browsing data", !(await b.msg({ do: "status" })).ok.note, (await b.msg({ do: "status" })).ok.note);
  await b.sw("globalThis.clockOffset = 0");


  // offline for more than 2 minutes (B's clock is moved on instead of waiting): on a site the others changed meanwhile,
  // B takes their state, also for what B changed there; a cookie only B has, and B's changes elsewhere, are shared
  for (const [h, n] of [["o1.test", "x"], ["o1.test", "y"], ["o2.test", "z"]]) await set(a, h, n, "old");
  check("sync: cookies for the offline test arrive", await both("x", "old", 45000) && await both("y", "old") && await both("z", "old"));
  plug.down();
  await set(b, "o1.test", "x", "b-offline"); await set(b, "o1.test", "n", "b-new"); await set(b, "o2.test", "z", "b-offline");
  await set(a, "o1.test", "y", "a-new");
  await sleep(2000); await b.sw("globalThis.clockOffset = 130000"); plug.up();
  check("sync: back after >2 min, the site the others changed is theirs", await both("y", "a-new", 45000) && await both("x", "old"), [await val(a, "x"), await val(b, "x")]);
  check("sync: back after >2 min, a cookie only this browser has is shared", await both("n", "b-new"), [await val(a, "n"), await val(b, "n")]);
  check("sync: back after >2 min, changes on sites nobody else touched are shared", await both("z", "b-offline"), [await val(a, "z"), await val(b, "z")]);
  const st = [(await a.msg({ do: "status" })).ok, (await b.msg({ do: "status" })).ok];
  check("sync: no errors, nothing pending", await until(async () => { const s = [(await a.msg({ do: "status" })).ok, (await b.msg({ do: "status" })).ok]; return s.every(x => !x.error && !x.pending); }), st);
  await a.close(); await b.close(); plug.down();
}
