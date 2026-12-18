// Real Chrome profiles, a real Firefox, the real extension and server, and a tiny site with real logins.
// bun test/e2e.ts   (SYNC_SERVER=http://… to test a deployed server; FIREFOX=<binary> to pick a Firefox, FIREFOX=none to skip it)
// The server is the Rust server in server/ (built with cargo, or SERVER_BIN=<binary>).
// Compatibility with an older release (optional): OLD_EXT=<old extension folder> OLD_SERVER=<old server.ts> bun test/e2e.ts
// runs the old extension next to this one, swaps the old Bun server and the new server on the same database, and upgrades
// the old install in place. The old folders are only read (copied to a temp dir).
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import * as L from "../extension/lib.js";
import { serverCmd } from "./server-cmd";
const root = join(import.meta.dir, ".."), tmp = realpathSync(mkdtempSync("/tmp/cookie-sync-"));
const bdir = join(homedir(), ".agent-browser/browsers");
const chrome = process.env.CHROME ?? [...new Bun.Glob("**/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing").scanSync({ cwd: bdir, absolute: true })][0];
const firefoxBin = process.env.FIREFOX === "none" ? "" : process.env.FIREFOX ??
  ["/Applications/Firefox.app/Contents/MacOS/firefox"].find(f => existsSync(f)) ?? Bun.which("firefox") ?? "";
const VERSION = (await Bun.file(join(root, "extension/manifest.json")).json()).version;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (name: string, ok: boolean, info: unknown = "") => { if (!ok) fails++; console.log(ok ? "PASS" : "FAIL", name, ok ? "" : JSON.stringify(info)); };
const until = async (f: () => Promise<boolean>, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(250); } return false; };

const procs: any[] = [];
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
  if (!sid) h["set-cookie"] = "visitor=1; Path=/; Max-Age=86400";
  return new Response(sid && sessions.has(sid) ? "IN" : "OUT", { headers: h });
} });

class Browser {
  id = 0; cb = new Map<number, any>(); ws!: WebSocket; ext: string; page!: string; tab!: string; proc: any;
  constructor(public name: string, public port: number, public dir = root + "/extension") {
    this.ext = [...new Bun.CryptoHasher("sha256").update(dir).digest("hex").slice(0, 32)].map(x => String.fromCharCode(97 + parseInt(x, 16))).join("");
  }
  async launch() {
    this.proc = Bun.spawn([chrome, `--user-data-dir=${tmp}/${this.name}`, `--remote-debugging-port=${this.port}`, `--load-extension=${this.dir}`, "--headless=new",
      "--no-first-run", "--use-mock-keychain", "--host-resolver-rules=MAP *.test 127.0.0.1", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    procs.push(this.proc);
    let v: any; await until(async () => !!(v = await fetch(`http://127.0.0.1:${this.port}/json/version`).then(r => r.json()).catch(() => null)));
    this.ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise(r => (this.ws.onopen = r));
    this.ws.onmessage = e => { const m = JSON.parse(e.data as string); if (m.id) { this.cb.get(m.id)?.(m); this.cb.delete(m.id); } };
    await until(async () => { const t = (await this.cmd("Target.getTargets")).targetInfos.find((t: any) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${this.ext}/`)); return !!t; }) || console.log("extension worker not seen");
    this.page = await this.open(`chrome-extension://${this.ext}/popup.html`); this.tab = await this.open("about:blank");
  }
  cmd(method: string, params: any = {}, sessionId?: string): Promise<any> { const id = ++this.id; return new Promise((ok, no) => { this.cb.set(id, (m: any) => m.error ? no(new Error(method + ": " + m.error.message)) : ok(m.result)); this.ws.send(JSON.stringify({ id, method, params, sessionId })); }); }
  async open(u: string) { const { targetId } = await this.cmd("Target.createTarget", { url: u }); await sleep(500); return (await this.cmd("Target.attachToTarget", { targetId, flatten: true })).sessionId; }
  async js(x: string, s = this.page) { const r = await this.cmd("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }, s); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; }
  msg(o: any) { return this.js(`chrome.runtime.sendMessage(${JSON.stringify(o)})`); }
  async go(u: string) { await this.cmd("Page.navigate", { url: u }, this.tab); await sleep(400); return this.js("document.body.innerText", this.tab); }
  get(name: string) { return this.js(`chrome.cookies.getAll({partitionKey:{}}).then(l=>l.filter(c=>c.name===${JSON.stringify(name)}))`); }
  set(o: any) { return this.js(`chrome.cookies.set(${JSON.stringify(o)})`); }
  async close() { await this.cmd("Browser.close").catch(() => {}); await this.proc.exited; }
  store(k: string | null = null) { return this.js(`chrome.storage.local.get(${JSON.stringify(k)})`); }
  badge() { return this.js("chrome.action.getBadgeText({})"); }
}
// Firefox through WebDriver BiDi (no Node, no geckodriver). The extension is installed as a temporary add-on, like
// about:debugging does. Extension pages can't be opened through BiDi, so the popup is opened as a tab from the browser
// chrome, which needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS. Hosts are resolved with network.dns.localDomains, so list them here.
const FF_UUID = "3c7b5f2e-6d1a-4b8e-9f00-c00c1e5f1fe0";
const FF_HOSTS = ["fa", "fb", "fc", "fd", "fi", "fj", "fk", "fl", "c1", "cf1", "cf2"].map(h => h + ".test");
class Firefox {
  id = 0; cb = new Map<number, any>(); ws!: WebSocket; page!: string; tab!: string; proc: any; prof: string;
  constructor(public name: string, public port: number, public dir: string) { this.prof = `${tmp}/${name}`; }
  async launch(install = true) {
    if (!existsSync(this.prof)) {
      mkdirSync(this.prof);
      const pref = (k: string, v: unknown) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`;
      writeFileSync(join(this.prof, "user.js"), [
        pref("extensions.webextensions.uuids", JSON.stringify({ [L_GECKO]: FF_UUID })),
        pref("network.dns.localDomains", FF_HOSTS.join(",")), pref("network.proxy.type", 0),
        pref("dom.security.https_first", false), pref("dom.security.https_first_schemeless", false),
        pref("extensions.webextOptionalPermissionPrompts", false),   // permissions.request still needs a real click
        pref("privacy.userContext.enabled", true), pref("browser.shell.checkDefaultBrowser", false),
      ].join("\n"));
    }
    this.proc = Bun.spawn([firefoxBin, "--headless", "--no-remote", "--profile", this.prof, `--remote-debugging-port=${this.port}`],
      { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }, stdout: "ignore", stderr: "ignore" });
    procs.push(this.proc);
    await until(async () => {
      try { const ws = new WebSocket(`ws://127.0.0.1:${this.port}/session`); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; }); this.ws = ws; return true; }
      catch { return false; }
    }, 30000);
    this.ws.onmessage = e => { const m = JSON.parse(e.data as string); if (m.id) { this.cb.get(m.id)?.(m); this.cb.delete(m.id); } };
    await this.cmd("session.new", { capabilities: {} });
    if (install) await this.install();
  }
  async install() {
    await this.cmd("webExtension.install", { extensionData: { type: "path", path: this.dir } });
    await this.chrome(`gBrowser.selectedTab = gBrowser.addTab("moz-extension://${FF_UUID}/popup.html", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }), 1`);
    await until(async () => !!(this.page = (await this.cmd("browsingContext.getTree", {})).contexts.find((c: any) => c.url.startsWith("moz-extension:"))?.context));
    await until(() => this.js("document.readyState === 'complete'").catch(() => false));
    this.tab = (await this.cmd("browsingContext.create", { type: "tab", background: true })).context;
  }
  cmd(method: string, params: any = {}): Promise<any> { const id = ++this.id; return new Promise((ok, no) => { this.cb.set(id, (m: any) => m.type === "error" ? no(new Error(method + ": " + m.message)) : ok(m.result)); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(x: string, target: any) {
    const r = await this.cmd("script.evaluate", { expression: `(async () => JSON.stringify(await (${x})))()`, target, awaitPromise: true });
    if (r.type === "exception") throw new Error(r.exceptionDetails.text);
    return r.result.type === "string" ? JSON.parse(r.result.value) : undefined;
  }
  js(x: string, ctx = this.page) { return this.eval(x, { context: ctx }); }
  async chrome(x: string) { return this.eval(x, { context: (await this.cmd("browsingContext.getTree", { "moz:scope": "chrome" })).contexts[0].context }); }
  addon() { return this.chrome(`AddonManager.getAddonByID(${JSON.stringify(L_GECKO)}).then(a => a && { temporary: a.temporarilyInstalled, active: a.isActive, warnings: WebExtensionPolicy.getByID(a.id)?.extension.warnings ?? [] })`); }
  msg(o: any) { return this.js(`chrome.runtime.sendMessage(${JSON.stringify(o)})`); }
  async go(u: string) { await this.cmd("browsingContext.navigate", { context: this.tab, url: u, wait: "complete" }); return this.js("document.body.innerText", this.tab); }
  get(name: string, all = false) { return this.js(`chrome.cookies.getAll(${all ? "{partitionKey:{}}" : "{}"}).then(l=>l.filter(c=>c.name===${JSON.stringify(name)}))`); }
  set(o: any) { return this.js(`chrome.cookies.set(${JSON.stringify(o)})`); }
  store(k: string | null = null) { return this.js(`chrome.storage.local.get(${JSON.stringify(k)})`); }
  badge() { return this.js("chrome.action.getBadgeText({})"); }
  // A real click, so the page handles user input (permissions.request needs it). BiDi input refuses extension pages,
  // so the mouse events are sent from the browser window to the tab's <browser> element, as Firefox's own tests do.
  async click(id: string) {
    await this.chrome(`gBrowser.selectedTab = gBrowser.tabs.find(t => t.linkedBrowser.currentURI.spec.startsWith("moz-extension:")), 1`);
    await sleep(300);
    const r = await this.js(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.getElementById(${JSON.stringify(id)}).getBoundingClientRect())`);
    await this.chrome(`(async b => { const r = b.getBoundingClientRect(), u = window.windowUtils, d = window.devicePixelRatio;
      const x = (window.mozInnerScreenX + r.left + ${r.x}) * d, y = (window.mozInnerScreenY + r.top + ${r.y}) * d;
      for (const m of [u.NATIVE_MOUSE_MESSAGE_MOVE, u.NATIVE_MOUSE_MESSAGE_BUTTON_DOWN, u.NATIVE_MOUSE_MESSAGE_BUTTON_UP])
        { u.sendNativeMouseEvent(x, y, m, 0, 0, b, null); await new Promise(ok => setTimeout(ok, 100)); }   // headless never calls an observer
      return 1; })(gBrowser.selectedBrowser)`);
  }
  async close() { await this.cmd("browser.close").catch(() => {}); await Promise.race([this.proc.exited, sleep(10000)]); this.proc.kill(); await this.proc.exited; }
}
const L_GECKO = "cookie-sync@enrzh.github.io";
let ffExt = "";
const buildFirefox = () => ffExt || (Bun.spawnSync(["bun", join(root, "scripts/build-firefox.ts"), (ffExt = join(tmp, "ext-firefox"))], { stdout: "ignore", stderr: "inherit" }), ffExt);

try {
  if (process.env.ONLY !== "firefox") await chromeOnly();   // ONLY=firefox: just the Chrome and Firefox part, while working on it
  if (firefoxBin) await firefox(S);
  else console.log("SKIP Firefox (not installed; set FIREFOX to its binary)");
  if (process.env.OLD_EXT && process.env.OLD_SERVER) await compat(S);
  else console.log("SKIP compatibility with an older release (set OLD_EXT and OLD_SERVER)");
} catch (e) { fails++; console.error(e); }
finally { for (const p of procs) p.kill(); app.stop(true); await sleep(800); rmSync(tmp, { recursive: true, force: true }); }
console.log(fails ? `${fails} FAILED` : "ALL PASSED"); process.exit(fails ? 1 : 0);

function S(n: string) { return `http://${n}.test:18993`; }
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

  await a.set({ url: "https://accounts.google.com/", name: "SID", value: "g" }); await a.set({ url: "https://x.sec.test/", name: "cf_clearance", value: "g" }); await sleep(2500);
  check("excluded site and bot-check cookies stay local", !(await b.get("SID")).length && !(await b.get("cf_clearance")).length);

  const seq = () => a.js("chrome.storage.local.get('seq').then(x=>x.seq)"); await sleep(1500); const s1 = await seq(); await sleep(6000); check("no echo loop when idle", s1 === await seq(), [s1, await seq()]);

  const before = (await b.get("sid")).length; for (let i = 0; i < 4; i++) await a.set({ url: `https://m${i}.test/`, name: "m", value: "1" }); await until(async () => (await b.get("m")).length === 4);
  await a.js("chrome.cookies.getAll({}).then(l=>Promise.all(l.map(c=>chrome.cookies.remove({url:(c.secure?'https':'http')+'://'+c.domain.replace(/^\\./,'')+c.path,name:c.name}))))"); await sleep(6000);
  check("clearing all cookies in A does not log B out", (await b.get("sid")).length === before && !(await a.get("sid")).length, [before, (await b.get("sid")).length]);
  await a.close(); const a2 = new Browser("a", 18996); await a2.launch();
  check("A gets its logins back after restart", await until(async () => (await a2.go(S("one"))) === "IN"), await a2.msg({ do: "status" }));
  await b.go(S("offline") + "/login");
  check("sync still runs after restart", await until(async () => (await a2.go(S("offline"))) === "IN"));
  // the same through the real popup: disconnect, then join again with the buttons
  await b.js(`window.confirm=()=>true; document.getElementById("leave").click()`); check("popup: disconnect shows setup", await until(() => b.js(`!document.getElementById("setup").hidden`)));
  await b.js(`document.getElementById("code").value=${JSON.stringify(code)}; document.getElementById("join").click()`);
  check("popup: join shows status", await until(() => b.js(`!document.getElementById("main").hidden && /^In sync/.test(document.getElementById("msg").textContent)`)), await b.js("document.getElementById('msg').textContent"));
  if (process.env.SHOT) { const r = await b.cmd("Page.captureScreenshot", { clip: { x: 0, y: 0, width: 340, height: 520, scale: 2 } }, b.page); await Bun.write(process.env.SHOT, Buffer.from(r.data, "base64")); }
  const st = (await b.msg({ do: "status" })).ok; check("no errors reported", st.error === "" && st.pending === 0, st);
  check("popup: status view shows server and synced cookies", await until(() => b.js(`document.getElementById("s-server").textContent === ${JSON.stringify(url)} && +document.getElementById("s-count").textContent.replace(/\D/g, "") > 0 && document.getElementById("s-last").textContent === "now"`)),
    await b.js(`document.querySelector(".stats").innerText`));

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
  await b.js(`document.getElementById("defaults").click()`);
  check("popup: restore built-in sites", await until(async () => { const s = (await b.msg({ do: "status" })).ok; return s.exclude.includes("paypal.com") && s.exclude.includes("excl.test"); }));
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
